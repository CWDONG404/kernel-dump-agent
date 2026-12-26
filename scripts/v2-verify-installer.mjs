// 仅读取当前项目构建的安装包。不要把未知来源的安装包交给构建工具。
// 不启动安装器或业务进程，不清理任何已有目录。验收成功后保留可独立启动的真实应用。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readSync,
  realpathSync, renameSync, writeFileSync
} from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkPackage } from './check-package.mjs'

const project = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..'))
const pkg = JSON.parse(readFileSync(join(project, 'package.json'), 'utf8'))
const release = join(project, 'release')
const unpacked = join(release, 'win-unpacked')
const fullZip = join(project, 'node_modules', 'electron-winstaller', 'vendor', '7z.exe')

function ordinaryDirectory(path) {
  assert.ok(lstatSync(path).isDirectory() && realpathSync(path) === path, '目录不能是链接或目录联接 ' + path)
}
function ordinaryFile(path) {
  const stat = lstatSync(path)
  assert.ok(stat.isFile() && stat.size >= 0, '只接受普通文件 ' + path)
  return stat.size
}

function prepare() {
  let root = project
  for (const segment of ['.tmp', 'installer-check']) {
    root = join(root, segment)
    if (!existsSync(root)) mkdirSync(root)
    ordinaryDirectory(root)
  }
  const run = mkdtempSync(join(root, 'run-'))
  ordinaryDirectory(run)
  return run
}

function innerTool() {
  // 仅查找本项目已经取得的 electron-builder 工具，不在验收时触发下载。
  const cache = join(project, '.electron-cache', 'builder', '7zip@1.0.0')
  if (existsSync(cache)) {
    ordinaryDirectory(cache)
    const tools = readdirSync(cache).filter(name => /^7zip-win-x64-[a-z0-9]+$/i.test(name))
      .map(name => join(cache, name, 'bin', '7za.exe')).filter(existsSync)
    if (tools.length === 1) {
      ordinaryDirectory(dirname(tools[0]))
      ordinaryFile(tools[0])
      return tools[0]
    }
  }
  return fullZip
}

function runTool(tool, args, cwd) {
  const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, TEMP: cwd, TMP: cwd }
  return execFileSync(tool, [...args, '-sccUTF-8', '-bd'], {
    env, cwd, windowsHide: true, shell: false, encoding: 'utf8', timeout: 180_000,
    maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']
  })
}

function listing(tool, type, archive, cwd) {
  const out = runTool(tool, ['l', '-t' + type, '-slt', '-ba', archive], cwd)
  return parseListing(out)
}
function parseListing(text) {
  const entries = []
  let current
  for (const line of text.split(/\r?\n/)) {
    const at = line.indexOf(' = ')
    if (at < 0) continue
    const key = line.slice(0, at)
    if (key === 'Path') {
      current = Object.create(null)
      entries.push(current)
    }
    if (current) current[key] = line.slice(at + 3)
  }
  assert.ok(entries.length, '7-Zip 未列出可验证条目')
  return entries
}

function canonical(path) {
  const parts = path.replaceAll('\\', '/').split('/')
  for (const part of parts) {
    assert.ok(part && !/[<>:"|?*\u0000-\u001f]/.test(part) && !/[. ]$/.test(part) &&
      !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part), '归档含无效路径 ' + path)
  }
  return parts.join('/')
}
function safeEntry(entry) {
  assert.ok(!entry['Symbolic Link'] && !entry['Hard Link'] && !entry['Reparse Point'] &&
    entry.Encrypted !== '+' && !/(?:^|\s)l[rwx-]{9}/.test(entry.Attributes ?? ''), '载荷含链接或加密内容')
  return canonical(entry.Path)
}

function inventory(root) {
  const items = new Map()
  function walk(path, prefix) {
    ordinaryDirectory(path)
    for (const name of readdirSync(path).sort()) {
      const key = canonical(prefix + name)
      const item = join(path, name)
      const info = lstatSync(item)
      if (info.isDirectory()) {
        items.set(key, null)
        walk(item, key + '/')
      } else {
        items.set(key, ordinaryFile(item))
      }
    }
  }
  walk(root, '')
  return items
}

function inspectEntries(entries, expected) {
  const seen = new Set()
  for (const entry of entries) {
    const name = safeEntry(entry)
    assert.ok(expected.has(name), '载荷含 win-unpacked 之外的内容 ' + name)
    const key = name.toLowerCase()
    assert.ok(!seen.has(key), '归档含重复条目 ' + name)
    seen.add(key)
    const isDir = entry.Folder === '+' || /^D/.test(entry.Attributes ?? '')
    assert.equal(isDir, expected.get(name) === null, '载荷文件类型不同 ' + name)
    if (!isDir) {
      assert.match(entry.Size ?? '', /^\d+$/)
      assert.equal(Number(entry.Size), expected.get(name), '载荷长度不符 ' + name)
    }
  }
  for (const [name, size] of expected) {
    if (size !== null) assert.ok(seen.has(name.toLowerCase()), '载荷缺少文件 ' + name)
  }
}

// 同时逐字节比较和计算验收摘要。流式处理 Electron 主程序，避免一次持有两个完整副本。
function digest(source, compared) {
  const a = Buffer.allocUnsafe(1024 * 1024)
  const b = compared ? Buffer.allocUnsafe(a.length) : null
  const hash = createHash('sha256')
  const file = openSync(source, 'r')
  let check
  try {
    if (compared) check = openSync(compared, 'r')
    let pos = 0
    while (true) {
      const bytes = readSync(file, a, 0, a.length, pos)
      if (b) {
        assert.equal(readSync(check, b, 0, b.length, pos), bytes, '载荷长度不同 ' + source)
        assert.ok(a.subarray(0, bytes).equals(b.subarray(0, bytes)), '载荷字节不同 ' + source)
      }
      if (!bytes) break
      hash.update(a.subarray(0, bytes))
      pos += bytes
    }
  } finally {
    closeSync(file)
    if (check !== undefined) closeSync(check)
  }
  return hash.digest('hex')
}

// 这里只报告嵌入式证书表是否存在，不将 PE 元数据当作签名信任链验证。
function hasCertificateTable(path) {
  const header = Buffer.alloc(8192)
  const fd = openSync(path, 'r')
  try {
    const length = readSync(fd, header)
    assert.equal(header.toString('ascii', 0, 2), 'MZ')
    const nt = header.readUInt32LE(60)
    assert.ok(nt <= length - 176 && header.readUInt32LE(nt) === 0x4550, '无效 PE 文件头')
    const magic = header.readUInt16LE(nt + 24)
    assert.ok(magic === 0x10b || magic === 0x20b)
    const security = nt + 24 + (magic === 0x20b ? 112 : 96) + 4 * 8
    return header.readUInt32LE(security) !== 0 && header.readUInt32LE(security + 4) !== 0
  } finally { closeSync(fd) }
}

async function verifyInstaller() {
  assert.equal(process.platform, 'win32', '请在 Windows x64 执行安装载荷验收')
  assert.equal(pkg.build.directories.output, 'release')
  const installerName = pkg.build.artifactName.replace('$' + '{version}', pkg.version).replace('$' + '{ext}', 'exe')
  assert.equal(installerName, 'KernelDumpAgent-Setup-' + pkg.version + '-x64.exe')
  assert.equal(basename(installerName), installerName)
  ordinaryDirectory(release)
  ordinaryDirectory(unpacked)
  const installer = join(release, installerName)
  assert.ok(ordinaryFile(installer) > 0)
  await checkPackage(unpacked)
  const reference = inventory(unpacked)
  const root = prepare()
  const payload = join(root, 'payload')
  mkdirSync(payload)
  const tool = innerTool()
  // NSIS 外壳需要支持 Nsis 格式的完整版。electron-winstaller 随依赖提供对应的 Windows 工具。
  ordinaryFile(fullZip)
  ordinaryFile(join(dirname(fullZip), '7z.dll'))
  const before = digest(installer)
  const outer = listing(fullZip, 'Nsis', installer, root)
  const packages = outer.filter(entry => /(?:^|[\\/])app-[^\\/]+\.(?:7z|zip)$/i.test(entry.Path))
  assert.equal(packages.length, 1, '应仅嵌入一份 x64 应用载荷')
  const innerName = safeEntry(packages[0])
  assert.match(innerName, /^(?:\$PLUGINSDIR\/)?app-64\.7z$/i)
  runTool(fullZip, ['e', '-tNsis', '-y', '-o' + root, installer, packages[0].Path], root)
  const archive = join(root, 'app-64.7z')
  assert.ok(ordinaryFile(archive) > 0)
  const entries = listing(tool, '7z', archive, root)
  inspectEntries(entries, reference)
  runTool(tool, ['x', '-t7z', '-y', '-o' + payload, archive], root)
  assert.deepEqual(inventory(payload), reference, '解包后文件与目录清单不一致')
  const files = []
  for (const [name, bytes] of reference) {
    if (bytes === null) continue
    const sha256 = digest(join(unpacked, name), join(payload, name))
    files.push({ name, bytes, sha256 })
  }
  await checkPackage(payload)
  assert.equal(digest(installer), before, '验收期间安装器内容发生变化')
  const executable = join(payload, pkg.build.productName + '.exe')
  const receipt = {
    version: pkg.version, installer: installerName, installerSha256: before, archiveSha256: digest(archive),
    innerName, payload: relative(project, payload), files,
    installerCertificateTable: hasCertificateTable(installer),
    appCertificateTable: hasCertificateTable(executable),
    signatureTrustVerified: false, installed: false, cleanMachineTested: false
  }
  if (process.argv.includes('--zip')) {
    const zipName = 'KernelDumpAgent-' + pkg.version + '-x64.zip'
    const tempZip = join(root, zipName)
    const published = join(release, zipName)
    const directory = join(root, '免安装 解压')
    // 从核对过的原始安装载荷取材。只把清单中的文件打入 ZIP，应用进程从未在此目录运行。
    // 日志、快捷方式和会话数据库不能进入安装目录。
    runTool(tool, ['a', '-tzip', '-mm=Deflate', '-mx=5', tempZip, ...files.map(f => f.name)], payload)
    const zipDigest = digest(tempZip)
    inspectEntries(listing(tool, 'zip', tempZip, root), reference)
    mkdirSync(directory)
    runTool(tool, ['x', '-tzip', '-y', '-o' + directory, tempZip], root)
    assert.deepEqual(inventory(directory), reference)
    for (const { name, sha256 } of files) {
      assert.equal(digest(join(directory, name), join(payload, name)), sha256)
    }
    await checkPackage(directory)
    assert.equal(digest(tempZip), zipDigest)
    if (existsSync(published)) ordinaryFile(published)
    renameSync(tempZip, published)
    receipt.zip = { file: zipName, sha256: zipDigest, extracted: relative(project, directory) }
    console.log('免安装 ZIP 已解压复核 ' + files.length + ' 个文件 · SHA-256 ' + zipDigest)
  }
  const report = join(root, 'receipt.json')
  writeFileSync(report, JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' })
  // 先完成所有检查和收据落盘，再同卷原子替换指针。失败不会把半成品交给桌面验收。
  const pointer = join(dirname(root), 'latest.json')
  const pending = join(root, 'latest.json.tmp')
  ordinaryDirectory(dirname(root))
  if (existsSync(pointer)) ordinaryFile(pointer)
  writeFileSync(pending, JSON.stringify({ payload, receipt: report }, null, 2) + '\n', { flag: 'wx' })
  renameSync(pending, pointer)
  console.log('已核验安装器内的 app-64.7z，' + files.length + ' 个应用文件与 win-unpacked 逐字节一致。')
  console.log('安装器 SHA-256 ' + before)
  console.log('验收记录 ' + report)
  console.log('KDA_PACKAGE_PATH=' + payload)
  console.log('应用程序 ' + executable)
  if (!receipt.installerCertificateTable || !receipt.appCertificateTable)
    console.log('安装器或应用未带嵌入式签名。')
  console.log('未验证签名信任链，未执行安装、快捷方式、卸载或干净机器测试。')
}

function selfTest() {
  const tree = new Map([['resources', null], ['resources/app.asar', 3]])
  const entries = parseListing('Path = resources\r\nAttributes = D\r\n\r\nPath = resources\\app.asar\r\nSize = 3\r\n')
  inspectEntries(entries, tree)
  for (const path of ['../file', 'X:\\outside', '\\\\host\\test', 'file:side', 'nul.txt', 'resources/file.']) {
    assert.throws(() => canonical(path))
  }
  assert.throws(() => inspectEntries(entries.slice(0, 1), tree))
  assert.throws(() => inspectEntries([...entries, entries[1]], tree))
  assert.throws(() => inspectEntries([{ ...entries[1], Size: '4' }], tree))
  assert.throws(() => inspectEntries([{ ...entries[1], 'Symbolic Link': 'target' }], tree))
  const dir = prepare()
  const left = join(dir, 'left')
  const right = join(dir, 'right')
  writeFileSync(left, Buffer.alloc(1024 * 1024 + 3, 9))
  writeFileSync(right, readFileSync(left))
  assert.equal(digest(left, right), digest(right))
  const changed = readFileSync(right)
  changed[changed.length - 1] ^= 1
  writeFileSync(right, changed)
  assert.throws(() => digest(left, right))
  assert.equal(typeof hasCertificateTable(join(project, 'node_modules', 'electron', 'dist', 'electron.exe')), 'boolean')
  console.log('安装载荷清单、路径、链接、长度、缺项及逐字节比较自测通过。未运行安装器。')
}

if (process.argv.includes('--self-test')) selfTest()
else await verifyInstaller()
