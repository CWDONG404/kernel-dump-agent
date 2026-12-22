import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { listPackage, extractFile } from '@electron/asar'

const root = resolve(process.env.KDA_PACKAGE_PATH || 'release/win-unpacked')
const folder = join(root, 'resources')
const archive = join(folder, 'app.asar')
const knownKey = process.env.KIMI_API_KEY?.trim()
const names = listPackage(archive).map(name => name.replaceAll('\\', '/').replace(/^\//, ''))
const manifest = JSON.parse(extractFile(archive, 'package.json'))
const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
assert.equal(manifest.version, pkg.version)
assert.equal(manifest.main, 'out/main/index.js')
assert.ok(statSync(join(root, pkg.build.productName + '.exe')).size > 0)
const expected = ['out/main/index.js', 'out/preload/index.cjs', 'out/renderer/index.html', 'package.json']
for (const name of expected) assert.ok(names.includes(name), '缺少 ' + name)
for (const name of names) {
  assert.ok(expected.includes(name) || /^out(?:\/(?:main|preload|renderer(?:\/assets(?:\/index-[\w-]+\.(?:css|js))?)?))?$/.test(name),
    '应用归档含意外文件 ' + name)
  if (!/\.(?:js|cjs|css|html|json)$/.test(name)) continue
  const file = extractFile(archive, join(...name.split('/'))).toString('utf8')
  if (knownKey && knownKey.length >= 8) assert.ok(!file.includes(knownKey), '归档含本地模型凭据 ' + name)
  assert.ok(!/[a-z]:[\\/]+users[\\/]+|-----BEGIN [^\n-]*PRIVATE KEY-----|\b(?:ghp_|github_pat_|sk-)[a-z\d_-]{22,}/i.test(file),
    '归档需核查本地标识或密钥 ' + name)
}
assert.deepEqual(readdirSync(folder).sort(), ['THIRD-PARTY-NOTICES.md', 'app.asar', 'licenses', 'native'].sort())
const engine = join(folder, 'native')
const runtime = JSON.parse(readFileSync(join(engine, 'dbgeng-runtime.json'), 'utf8').replace(/^\uFEFF/, ''))
assert.deepEqual(readdirSync(engine).sort(), [...runtime.files, 'LICENSE-Microsoft-Windows-SDK.rtf', 'dbgeng-runtime.json'].sort())
for (const item of runtime.files) {
  assert.ok(readFileSync(join(engine, item)).equals(readFileSync(join('resources/native', item))), '原生依赖内容不一致')
}
for (const name of ['lucide-react', 'react', 'react-dom', 'scheduler', 'zod']) {
  assert.ok(statSync(join(folder, 'licenses', name + '.txt')).size > 0)
}
console.log('应用归档、版本、原生依赖及许可文件检查通过')
