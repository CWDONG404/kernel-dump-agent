import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { extractFile, listPackage, statFile } from '@electron/asar'
import { getCurrentFuseWire } from '@electron/fuses'
import { comparisonKey } from './check-privacy.mjs'

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(project, 'package.json'), 'utf8'))
const product = 'Kernel Dump Agent V2'
const appId = 'com.cwdong404.kerneldumpagent.v2'
const modules = ['lucide-react', 'react', 'react-dom', 'scheduler', 'zod']
const core = ['dump-engine.exe', 'dbgeng.dll', 'dbgcore.dll', 'dbghelp.dll', 'dbgmodel.dll']
const development = [...core, 'msdia140.dll', 'symsrv.dll']
const sdk = 'LICENSE-Microsoft-Windows-SDK.rtf'
const runtimeName = 'dbgeng-runtime.json'
const notice = 'THIRD-PARTY-NOTICES.md'
const sha256 = data => createHash('sha256').update(data).digest('hex').toUpperCase()
const json = path => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))

function sameFiles(dir, files) {
  assert.ok(lstatSync(dir).isDirectory(), '目录缺失或为链接 ' + dir)
  assert.deepEqual(readdirSync(dir).sort(), [...files].sort(), '目录内容不符 ' + dir)
}
function ordinary(path) {
  const stat = lstatSync(path)
  assert.ok(stat.isFile() && stat.size > 0, '文件为空或为链接 ' + path)
  return readFileSync(path)
}
function identical(path, source) {
  const content = ordinary(path)
  assert.ok(content.equals(ordinary(source)), '分发内容与构建产物不同 ' + path)
  return content
}

function inspectApplication(folder, legacy, knownKey) {
  const archive = join(folder, 'app.asar')
  assert.ok(lstatSync(archive).isFile(), '应用归档不能为链接')
  const names = listPackage(archive).map(name => name.replaceAll('\\', '/').replace(/^\//, ''))
  const manifest = JSON.parse(extractFile(archive, 'package.json').toString('utf8'))
  assert.equal(manifest.version, legacy ? '0.5.0' : pkg.version)
  assert.equal(manifest.main, 'out/main/index.js')
  if (!legacy) assert.equal(manifest.name, pkg.name)
  const expected = ['out/main/index.js', 'out/preload/index.cjs', 'out/renderer/index.html', 'package.json']
  for (const name of expected) assert.ok(names.includes(name), '缺少 ' + name)
  assert.equal(new Set(names.map(name => name.toLowerCase())).size, names.length, '应用归档含大小写冲突')
  const files = new Map()
  for (const name of names) {
    const v1 = /^out(?:\/(?:main|preload|renderer(?:\/assets(?:\/index-[\w-]+\.(?:css|js))?)?))?$/
    const v2 = /^out(?:\/(?:main|preload|renderer(?:\/assets(?:\/[\w-]+-[\w-]+\.(?:css|js))?)?))?$/
    assert.ok(expected.includes(name) || (legacy ? v1 : v2).test(name), '应用归档含意外文件 ' + name)
    const local = join(...name.split('/'))
    const entry = statFile(archive, local, false)
    assert.ok(!entry.link && !entry.unpacked, '应用归档含链接或外置内容 ' + name)
    if (!/\.(?:js|cjs|css|html|json)$/.test(name)) {
      assert.ok(entry.files, '预期目录却遇到无后缀文件 ' + name)
      continue
    }
    const bytes = extractFile(archive, local, false)
    assert.ok(bytes.length, '应用文件为空 ' + name)
    const file = bytes.toString('utf8')
    if (knownKey) assert.ok(!file.includes(knownKey), '归档含本地模型凭据')
    assert.ok(!/[a-z]:[\\/]+users[\\/]+|-----BEGIN [^\n-]*PRIVATE KEY-----|\b(?:ghp_|github_pat_|sk-)[a-z\d_-]{22,}/i.test(file),
      '归档需核查本地标识或密钥 ' + name)
    if (legacy) continue
    assert.ok(!/(?:authorization["']?\s*[:=]\s*["']?(?:bearer|basic)\s+[\w.+=/-]{16,}|(?:api[_-]?key|password|access[_-]?token|secret)\s*["']?\s*[:=]\s*["'][\w+/=.-]{16,}["'])/i.test(file),
      '归档出现明文凭据特征 ' + name)
    assert.ok(!/(?:analysis:rehearse|analysis:authorize-joint|analysis:example|com\.local\.kerneldumpagent|Kernel Dump Agent Pro|KDA_FIXTURE|__KDA_(?:MOCK|FAKE|TEST)__|fixture-dump\.mjs)/i.test(file),
      '归档混入上一版入口或测试替身 ' + name)
    if (name !== 'package.json') {
      assert.ok(bytes.equals(ordinary(join(project, local))), '归档与当前生产构建不同 ' + name)
    }
    files.set(name, file)
  }
  if (legacy) return
  const html = files.get('out/renderer/index.html')
  assert.match(html, /<title>\s*Kernel Dump Agent V2\s*<\/title>/i)
  assert.match(html, /Content-Security-Policy/i)
  assert.ok(!/<script\b[^>]*\bsrc\s*=\s*["'](?:https?:|\/\/|file:|data:)/i.test(html), '页面引用了外部脚本')
  for (const ext of ['js', 'css']) {
    const assets = [...files.keys()].filter(name => name.startsWith('out/renderer/assets/') && name.endsWith('.' + ext))
    assert.ok(assets.some(name => html.includes(name.slice('out/renderer/'.length))), '页面未引用归档内的 ' + ext)
  }
  const preload = files.get('out/preload/index.cjs')
  for (const channel of ['kda:snapshot', 'kda:state', 'kda:request', 'kda:drop', 'kda:raw', 'kda:report']) {
    assert.ok(preload.includes(channel), 'V2 预加载桥缺少 ' + channel)
  }
  const main = files.get('out/main/index.js')
  assert.ok(main.includes('--v2') && main.includes('dump-engine.exe'), '缺少 V2 原生连接入口')
}

function inspectRuntime(folder, legacy) {
  const engine = join(folder, 'native')
  const source = legacy && process.env.KDA_V1_NATIVE_PATH
    ? resolve(process.env.KDA_V1_NATIVE_PATH) : join(project, 'resources', 'native')
  const runtime = json(join(engine, runtimeName))
  const expected = legacy ? development : core
  sameFiles(engine, [...expected, sdk, runtimeName])
  assert.deepEqual([...runtime.files].sort(), [...expected].sort(), '调试器清单与分发范围不符')
  for (const item of expected) identical(join(engine, item), join(source, item))
  const text = identical(join(engine, sdk), join(source, sdk))
  assert.equal(sha256(text), 'DD07EB178E00C6BBA4148457FC00FF77CD4887EB521D504186FE59C9EC8BBE62')
  if (legacy) return
  const built = json(join(source, runtimeName))
  assert.deepEqual([...built.files].sort(), [...development].sort(), '开发清单被打包步骤覆盖')
  assert.deepEqual(runtime, {
    package: 'Microsoft.Debugging.Platform.DbgEng',
    version: '20260319.1511.0',
    sha256: '875678516F9CEED4A1C8B9B106D165106FCAA38723AD7C584C47B95B231600DE',
    architecture: 'x64',
    workerSha256: sha256(ordinary(join(engine, 'dump-engine.exe'))),
    files: core
  })
  for (const key of ['package', 'version', 'sha256', 'architecture', 'workerSha256']) {
    assert.equal(runtime[key], built[key], '原生构建身份不一致 ' + key)
  }
}

async function inspectElectron(root, entry) {
  const electron = join(project, 'node_modules', 'electron', 'dist')
  const source = readdirSync(electron)
  const expected = source.filter(name => !['electron.exe', 'LICENSE', 'version'].includes(name))
  // electron-builder 直接使用已解压的 Electron 时可能保留 version，保留时同样核对内容。
  if (readdirSync(root).includes('version')) expected.push('version')
  sameFiles(root, [...expected, 'LICENSE.electron.txt', entry])
  for (const name of expected) {
    if (name !== 'resources' && name !== 'locales') identical(join(root, name), join(electron, name))
  }
  identical(join(root, 'LICENSE.electron.txt'), join(electron, 'LICENSE'))
  const locales = pkg.build.electronLanguages.map(code => code + '.pak')
  sameFiles(join(root, 'locales'), locales)
  for (const file of locales) identical(join(root, 'locales', file), join(electron, 'locales', file))
  assert.deepEqual(await getCurrentFuseWire(join(root, entry)), await getCurrentFuseWire(join(electron, 'electron.exe')),
    'Electron fuses 与上游运行时不一致')
}

export async function checkPackage(root, legacy = false, knownKey) {
  if (!legacy) {
    assert.equal(pkg.build.appId, appId)
    assert.equal(pkg.build.productName, product)
    assert.match(pkg.version, /^2\./)
  }
  const folder = join(root, 'resources')
  const entry = (legacy ? 'Kernel Dump Agent' : product) + '.exe'
  const exe = lstatSync(join(root, entry))
  assert.ok(exe.isFile() && exe.size > 0)
  sameFiles(folder, [notice, 'app.asar', 'licenses', 'native'])
  inspectApplication(folder, legacy, knownKey)
  inspectRuntime(folder, legacy)
  const licenses = join(folder, 'licenses')
  if (!legacy) {
    identical(join(folder, notice), join(project, notice))
    sameFiles(licenses, modules.map(name => name + '.txt'))
    await inspectElectron(root, entry)
  }
  for (const name of modules) {
    const file = join(licenses, name + '.txt')
    if (legacy) ordinary(file)
    else identical(file, join(project, 'node_modules', name, 'LICENSE'))
  }
  console.log((legacy ? 'V1' : 'V2') + ' 应用归档、入口、版本、原生依赖与许可文件检查通过')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  if (new Set(args).size !== args.length || args.some(arg => !['--v1', '--compare-kimi-key'].includes(arg))) {
    throw Error('只支持可选的 --v1 和 --compare-kimi-key，后者授权读取本机 Kimi 凭据，仅用于归档比对。')
  }
  const legacy = args.includes('--v1') || pkg.version === '0.5.0'
  const key = comparisonKey(args.includes('--compare-kimi-key'))
  await checkPackage(resolve(process.env.KDA_PACKAGE_PATH || join(project, 'release', 'win-unpacked')), legacy, key)
}
