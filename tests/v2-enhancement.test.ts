import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, writeFileSync } from 'node:fs'
import { copyFile, link, mkdir, mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import https, { type RequestOptions } from 'node:https'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import test, { type TestContext } from 'node:test'
import { enhancementInfo, installEnhancement, locateEngine, verifiedSdkLicense } from '../src/main/v2/enhancement'

const version = '20260319.1511.0'
const packageName = 'Microsoft.Debugging.Platform.DbgEng.' + version + '.nupkg'
const cache = resolve('.native-cache')
const pkg = join(cache, packageName)
const license = join(cache, 'WinSDK-License.rtf')
const dlls = join(cache, 'dbgeng-' + version, 'content', 'amd64')
const core = ['dbgcore.dll', 'dbgeng.dll', 'dbghelp.dll', 'dbgmodel.dll']
const workerName = 'dump-engine.exe'
const manifestName = 'dbgeng-runtime.json'
const licenseName = 'LICENSE-Microsoft-Windows-SDK.rtf'
const hasPackages = [pkg, license, ...[...core, 'msdia140.dll'].map(name => join(dlls, name))].every(f => existsSync(f))
const local = { skip: hasPackages ? false : '深度核验需要已通过项目 native:restore 准备的固定微软包，测试本身不联网' }

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex').toUpperCase()
const options = () => ({ approved: true, signal: new AbortController().signal, packageFile: pkg })

async function workspace(t: TestContext) {
  const temp = resolve(tmpdir())
  const path = await mkdtemp(join(temp, 'kda-enh-test-'))
  t.after(async () => {
    assert.equal(dirname(resolve(path)), temp)
    assert.match(basename(path), /^kda-enh-test-[\w-]+$/)
    await rm(path, { recursive: true, force: true, maxRetries: 3 })
  })
  return { path, base: join(path, '模拟安装'), data: join(path, '本机数据') }
}

// 自造的占位 worker 只用于摘要和目录选择测试，不具备任何可执行内容。
async function fixture(t: TestContext) {
  const dirs = await workspace(t)
  await mkdir(dirs.base)
  for (const filename of core) await copyFile(join(dlls, filename), join(dirs.base, filename))
  await copyFile(license, join(dirs.base, licenseName))
  async function build(name: string, dev = false) {
    const body = Buffer.from('inert-fixture-' + name)
    const digest = hash(body)
    await writeFile(join(dirs.base, workerName), body)
    await writeFile(join(dirs.base, manifestName), '\uFEFF' + JSON.stringify({
      package: 'Microsoft.Debugging.Platform.DbgEng', version, sha256: enhancementInfo.sha256, architecture: 'x64',
      workerSha256: digest, files: [workerName, ...core, ...(dev ? ['msdia140.dll'] : [])]
    }))
    return digest
  }
  const workerSha = await build('one')
  return { ...dirs, workerSha, build }
}

function noNetwork(t: TestContext) {
  return t.mock.method(https, 'get', () => { throw new Error('禁止任何公网访问') })
}

type FakeReply = { status: number; body?: Buffer[]; headers?: Record<string, string>; complete?: boolean }
function mockNuget(t: TestContext, response: () => FakeReply) {
  const get = (url: string, request: RequestOptions, callback: (reply: IncomingMessage) => void) => {
    assert.equal(url, enhancementInfo.url)
    assert.equal(request.agent, false)
    assert.equal(request.rejectUnauthorized, true)
    assert.equal(request.minVersion, 'TLSv1.2')
    assert.deepEqual(request.headers, { 'Accept-Encoding': 'identity', 'User-Agent': 'KernelDumpAgent/2' })
    const result = response()
    const reply = Object.assign(Readable.from(result.body ?? []), {
      statusCode: result.status, headers: result.headers ?? {}, complete: result.complete ?? true
    })
    callback(reply as unknown as IncomingMessage)
    return new EventEmitter()
  }
  return t.mock.method(https, 'get', get as unknown as typeof https.get)
}

test('下载元数据固定，拒绝未经用户批准、预先取消和无效安装目录，不访问网络或写文件', async t => {
  const { base, data, path } = await workspace(t)
  const net = noNetwork(t)
  assert.ok(Object.isFrozen(enhancementInfo))
  assert.equal(enhancementInfo.url, 'https://api.nuget.org/v3-flatcontainer/microsoft.debugging.platform.dbgeng/' +
    version + '/' + packageName.toLowerCase())
  assert.equal(enhancementInfo.license, 'https://aka.ms/WinSDKLicenseURL')
  assert.equal(enhancementInfo.bytes, 21_999_785)
  assert.equal(enhancementInfo.sha256, '875678516F9CEED4A1C8B9B106D165106FCAA38723AD7C584C47B95B231600DE')
  await assert.rejects(installEnhancement(base, data, { approved: false, signal: new AbortController().signal }), /许可/)
  await assert.rejects(installEnhancement(base, data, { ...options(), approved: false }), /许可/)
  await assert.rejects(installEnhancement(base, data, { approved: true, signal: AbortSignal.abort() }), { name: 'AbortError' })
  await assert.rejects(locateEngine(base, data), /核验/)
  await assert.rejects(verifiedSdkLicense(base), /许可/)
  await assert.rejects(installEnhancement(base, data, { ...options(), packageFile: undefined }), /安装失败/)
  assert.deepEqual(await readdir(path), [])
  assert.equal(net.mock.callCount(), 0)
})

test('离线安装保留原始 NuGet 与许可，仅解出固定 DIA，基础目录不变，升级或重启均重新核验', local, async t => {
  const { base, data, build, workerSha } = await fixture(t)
  const net = noNetwork(t)
  const names = await readdir(base)
  const before = { exe: join(base, workerName), dia: false }
  assert.deepEqual(await locateEngine(base, data), before)
  assert.ok(!existsSync(data))
  const events: number[] = []
  const result = await installEnhancement(base, data, { ...options(), progress: n => events.push(n) })
  const dir = join(data, 'debugger-enhancement', version + '-' + workerSha)
  assert.deepEqual(result, { exe: join(dir, workerName), dia: true })
  assert.deepEqual(await readdir(base), names)
  assert.deepEqual((await readdir(dir)).sort(), [...core, 'msdia140.dll', workerName, packageName, licenseName].sort())
  assert.equal(hash(await readFile(join(dir, packageName))), enhancementInfo.sha256)
  assert.deepEqual(await readFile(join(dir, licenseName)), await readFile(license))
  assert.equal(hash(await readFile(join(dir, 'msdia140.dll'))), '3499CF0BF1EE71EE04C197C9376FA8438964B557FC172A861572CAE21ABACD36')
  assert.ok(events.length > 1 && events.every((v, i) => v > (events[i - 1] ?? 0)))
  assert.equal(events.at(-1), enhancementInfo.bytes)
  assert.deepEqual(await locateEngine(base, data), result)
  assert.deepEqual(await installEnhancement(base, data, { approved: true, signal: new AbortController().signal }), result)
  const changed = await build('two')
  assert.notEqual(workerSha, changed)
  assert.deepEqual(await locateEngine(base, data), before)
  assert.ok(existsSync(result.exe))
  assert.equal(net.mock.callCount(), 0)
})

test('开发目录只认固定版本 DIA，拒绝错误 worker、附加 DLL 和篡改后的同长度文件', local, async t => {
  const { base, data, build } = await fixture(t)
  const net = noNetwork(t)
  const dia = join(base, 'msdia140.dll')
  await copyFile(join(dlls, 'msdia140.dll'), dia)
  await assert.rejects(locateEngine(base, data), /额外/)
  await build('one', true)
  assert.deepEqual(await locateEngine(base, data), { exe: join(base, workerName), dia: true })
  assert.equal((await installEnhancement(base, data, options())).dia, true)
  assert.ok(!existsSync(data))
  await writeFile(join(base, workerName), 'inert-fixture-bad')
  await assert.rejects(locateEngine(base, data), /摘要/)
  await build('one', true)
  const extra = join(base, 'surprise.dll')
  await writeFile(extra, 'inert')
  await assert.rejects(locateEngine(base, data), /额外/)
  await unlink(extra)
  for (const name of ['msdia140.dll', 'dbghelp.dll', licenseName]) {
    const file = join(base, name)
    const original = await readFile(file)
    const tampered = Buffer.from(original)
    tampered[5] = tampered[5]! ^ 1
    await writeFile(file, tampered)
    await assert.rejects(locateEngine(base, data), /摘要|SHA-256/)
    await writeFile(file, original)
  }
  assert.equal(net.mock.callCount(), 0)
})

test('外部打开 SDK 许可前校验原件，拒绝修改、额外链接和相对路径，独立于运行库状态', local, async t => {
  const { base, path } = await workspace(t)
  const net = noNetwork(t)
  await mkdir(base)
  const file = join(base, licenseName)
  await copyFile(license, file)
  assert.equal(await verifiedSdkLicense(base), file)
  await assert.rejects(verifiedSdkLicense('relative'), /许可/)
  const other = join(path, 'another-copy.rtf')
  await link(file, other)
  await assert.rejects(verifiedSdkLicense(base), /许可/)
  await unlink(other)
  const content = await readFile(file)
  content[12] = content[12]! ^ 1
  await writeFile(file, content)
  await assert.rejects(verifiedSdkLicense(base), /许可/)
  assert.equal(net.mock.callCount(), 0)
})

test('拒绝外部链接、错误文件和篡改的完整包，取消及失败不创建可启动的增强目录', local, async t => {
  const { path, base, data } = await fixture(t)
  const net = noNetwork(t)
  const original = await readFile(pkg)
  const clone = join(path, 'candidate.nupkg')
  await writeFile(clone, original.subarray(0, 4096))
  await assert.rejects(installEnhancement(base, data, { ...options(), packageFile: clone }), /大小/)
  original[100] = original[100]! ^ 1
  await writeFile(clone, original)
  await assert.rejects(installEnhancement(base, data, { ...options(), packageFile: clone }), /SHA-256/)
  await link(clone, join(path, 'alternate.nupkg'))
  await assert.rejects(installEnhancement(base, data, { ...options(), packageFile: clone }), /硬链接/)
  await assert.rejects(installEnhancement(base, base, options()), /分开/)
  await assert.rejects(installEnhancement(base, join(base, 'sub'), options()), /分开/)
  for (const unsafe of ['', 'relative.nupkg', '\\\\server\\share\\x.nupkg', 'https://example.invalid/x.nupkg',
    path + '/../example.nupkg', join(path, 'private-name.txt')]) {
    await assert.rejects(installEnhancement(base, data, { ...options(), packageFile: unsafe }),
      (e: Error) => !/private-name|example.invalid|server|relative.nupkg/.test(e.message))
  }
  const controller = new AbortController()
  await assert.rejects(installEnhancement(base, data, {
    ...options(), signal: controller.signal, progress: () => controller.abort()
  }), { name: 'AbortError' })
  assert.ok(!existsSync(data))
  const redirected = join(path, 'junction')
  const other = join(path, 'other')
  await mkdir(other)
  try {
    await symlink(other, redirected, process.platform === 'win32' ? 'junction' : 'dir')
    await assert.rejects(installEnhancement(base, redirected, options()))
    await assert.rejects(locateEngine(base, redirected))
    assert.deepEqual(await readdir(other), [])
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error
    t.diagnostic('当前环境无法创建目录联接，其他路径与硬链接检查仍执行')
  }
  assert.equal(net.mock.callCount(), 0)
})

test('增强目录出现外部文件、DLL、修改或硬链接时不返回污染后的引擎路径', local, async t => {
  const { path, base, data } = await fixture(t)
  const net = noNetwork(t)
  const result = await installEnhancement(base, data, options())
  const dir = dirname(result.exe)
  for (const name of ['new.dll', workerName + '.local']) {
    await writeFile(join(dir, name), 'inert')
    await assert.rejects(locateEngine(base, data), /额外/)
    await assert.rejects(installEnhancement(base, data, options()), /额外/)
    await unlink(join(dir, name))
  }
  for (const name of [workerName, 'dbgeng.dll', 'msdia140.dll', licenseName, packageName]) {
    const file = join(dir, name)
    const original = await readFile(file)
    await writeFile(file, Buffer.alloc(original.length))
    await assert.rejects(locateEngine(base, data), /SHA-256/)
    await writeFile(file, original)
  }
  await link(join(dir, 'msdia140.dll'), join(path, 'linked-dll'))
  await assert.rejects(locateEngine(base, data), /硬链接/)
  assert.equal(net.mock.callCount(), 0)
})

test('安装期间基础文件发生变化时拒绝发布，仅清理本次新建的临时副本', local, async t => {
  const { base, data } = await fixture(t)
  const net = noNetwork(t)
  const root = join(data, 'debugger-enhancement')
  await mkdir(root, { recursive: true })
  const original = join(root, 'older-build')
  await writeFile(original, 'leave-intact')
  let changed = false
  await assert.rejects(installEnhancement(base, data, {
    ...options(), progress: () => {
      if (changed) return
      changed = true
      writeFileSync(join(base, 'dbgcore.dll'), 'changed')
    }
  }), /大小|摘要/)
  assert.ok(changed)
  assert.deepEqual(await readdir(root), ['older-build'])
  assert.equal(await readFile(original, 'utf8'), 'leave-intact')
  assert.equal(net.mock.callCount(), 0)
})

test('模拟 NuGet 只允许固定 HTTPS 地址，拒绝重定向、大小不符、内容截断、摘要变化和签名 URL 泄漏', local, async t => {
  const { base, data } = await fixture(t)
  const archive = await readFile(pkg)
  const short = Buffer.alloc(10)
  const opts = { approved: true, signal: new AbortController().signal }
  for (const reply of [
    () => ({ status: 302, headers: { location: 'https://example.invalid/no-forward' } }),
    () => ({ status: 200, headers: { 'content-encoding': 'gzip' } }),
    () => ({ status: 206, body: [short] }),
    () => ({ status: 200, body: [short], complete: false }),
    () => ({ status: 200, body: [short], headers: { 'content-length': String(archive.length + 1) } }),
    () => ({ status: 200, body: [archive, short] }),
    () => ({ status: 200, body: [Buffer.alloc(archive.length)] }),
    () => { throw Error('private-network-message') }
  ]) {
    const mock = mockNuget(t, reply)
    await assert.rejects(installEnhancement(base, data, opts),
      (e: Error) => !/example.invalid|private-network-message/.test(e.message))
    assert.equal(mock.mock.callCount(), 1)
    assert.ok(!existsSync(data))
    mock.mock.restore()
  }
  const mock = mockNuget(t, () => ({ status: 200, body: [archive.subarray(0, 1_000_000), archive.subarray(1_000_000)] }))
  const controller = new AbortController()
  await assert.rejects(installEnhancement(base, data, {
    approved: true, signal: controller.signal, progress: () => controller.abort()
  }), { name: 'AbortError' })
  const events: number[] = []
  const installed = await installEnhancement(base, data, { ...opts, progress: v => events.push(v) })
  assert.deepEqual(events, [1_000_000, archive.length])
  assert.equal(installed.dia, true)
  assert.equal(mock.mock.callCount(), 2)
})
