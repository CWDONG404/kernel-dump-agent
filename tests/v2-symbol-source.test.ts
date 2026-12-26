import assert from 'node:assert/strict'
import { link, mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import test, { type TestContext } from 'node:test'
import {
  fetchPublicKernelImage, fetchPublicSymbols, planModuleSymbols, planPublicKernelImage, planPublicSymbols, resolvePublicKernelImage,
  verifyPdb, type PublicSymbolResult
} from '../src/main/v2/symbol-source'
import { MicrosoftFile, symbolHttp } from '../src/main/v2/symbol-source/network'
import type { NativeModule } from '../src/shared/v2/native'

const guid = '00112233445566778899AABBCCDDEEFF'
const bytesGuid = Buffer.from('33221100554477668899aabbccddeeff', 'hex')
const request = { moduleName: 'nt', pdbName: 'ntkrnlmp.pdb', guid, age: 15 }
const image = { moduleName: 'nt', timeDateStamp: 0x0123abcd, sizeOfImage: 0xabc000 }
const key = guid + 'f'
const msdl = 'https://msdl.microsoft.com/download/symbols/'
const blob = 'https://vsblobprodscussu5shard65.blob.core.windows.net/b-' + 'a'.repeat(32) +
  '/' + '7'.repeat(66) + '.blob?sv=1&sr=b&sig=sample-only&se=2050&sp=r'

async function temporary(t: TestContext) {
  const root = resolve(tmpdir())
  const path = await mkdtemp(join(root, 'kda-symbol-test-'))
  t.after(async () => {
    assert.equal(dirname(resolve(path)), root)
    assert.match(basename(path), /^kda-symbol-test-[\w-]+$/)
    await rm(path, { recursive: true, force: true })
  })
  return path
}

// 特意拆开、倒序排列目录页，并让 #0 流占一页。禁止通过固定偏移或扫描 GUID 假装匹配。
function syntheticPdb() {
  const data = Buffer.alloc(5120)
  data.write('Microsoft C/C++ MSF 7.00\r\n\x1aDS\0\0\0', 'latin1')
  data.writeUInt32LE(512, 32)
  data.writeUInt32LE(1, 36)
  data.writeUInt32LE(10, 40)
  data.writeUInt32LE(532, 44)
  data.writeUInt32LE(3, 52)
  data.writeUInt32LE(7, 3 * 512)
  data.writeUInt32LE(4, 3 * 512 + 4)
  data.writeUInt32LE(130, 7 * 512)
  data.writeUInt32LE(18, 7 * 512 + 4)
  data.writeUInt32LE(96, 7 * 512 + 8)
  data.writeUInt32LE(0xffffffff, 7 * 512 + 12)
  data.writeUInt32LE(8, 4 * 512 + 12)
  data.writeUInt32LE(9, 4 * 512 + 16)
  data.writeUInt32LE(20000404, 9 * 512)
  data.writeUInt32LE(request.age, 9 * 512 + 8)
  bytesGuid.copy(data, 9 * 512 + 12)
  return data
}

function response(statusCode: number, body: Buffer[] = [], headers: Record<string, string> = {}, complete = true) {
  return Object.assign(Readable.from(body), { statusCode, headers, complete }) as unknown as IncomingMessage
}

test('PDB 信息流更新后仍以非零 DBI Age 核实映像，拒绝未来版本和互相矛盾的 DBI', async t => {
  const file = join(await temporary(t), 'public.pdb')
  const data = syntheticPdb()
  data.writeUInt32LE(536, 44)
  data.writeUInt32LE(64, 7 * 512 + 16)
  data.writeUInt32LE(5, 4 * 512 + 20)
  data.writeInt32LE(-1, 5 * 512)
  data.writeUInt32LE(19990903, 5 * 512 + 4)
  data.writeUInt32LE(1, 5 * 512 + 8)
  data.writeUInt32LE(2, 9 * 512 + 8)
  await writeFile(file, data)
  assert.equal(await verifyPdb(file, guid, 1), 'matched')
  assert.equal(await verifyPdb(file, guid, 2), 'mismatch')
  assert.equal(await verifyPdb(file, '1'.repeat(32), 1), 'mismatch')
  data.writeUInt32LE(3, 5 * 512 + 8)
  await writeFile(file, data)
  assert.equal(await verifyPdb(file, guid, 3), 'mismatch')
  data.writeUInt32LE(0, 5 * 512 + 8)
  await writeFile(file, data)
  assert.equal(await verifyPdb(file, guid, 2), 'matched')
  assert.equal(await verifyPdb(file, guid, 1), 'mismatch')
  data.writeUInt32LE(0, 5 * 512)
  await writeFile(file, data)
  assert.equal(await verifyPdb(file, guid, 2), 'invalid')
})

test('公共符号预览只留下白名单四元组，拒绝任意路径、伪装名称、越界数值及冲突键', () => {
  const extra = { ...request, modelToken: 'do-not-forward', localFolder: 'private' }
  const ndis = { ...request, moduleName: 'ndis.sys', pdbName: 'ndis.pdb' }
  assert.deepEqual(planPublicSymbols([
    ndis, extra, { ...request, guid: '{00112233-4455-6677-8899-aabbccddeeff}' },
    { ...request, moduleName: 'NTOSKRNL.EXE', pdbName: 'NTKRNLMP.PDB' }
  ]), [request, ndis])
  for (const bad of [
    { moduleName: 'nt.sys' }, { moduleName: 'ntosKrnl.exe' }, { moduleName: 'nt/..' }, { moduleName: 'unknown.sys' },
    { pdbName: '../ntkrnlmp.pdb' }, { pdbName: 'fake.pdb' }, { pdbName: 'ndis.pdb' },
    { pdbName: 'ntkrnlmp.pdb?extra=secret' }, { pdbName: 'ntkrnlmp.pdb\0' }, { guid: guid + '/x' },
    { guid: '0'.repeat(32) }, { guid: '-' + guid }, { age: 1.1 }, { age: -5 }, { age: 0 }, { age: 2 ** 32 }
  ]) assert.deepEqual(planPublicSymbols([{ ...request, ...bad }]), [])
  assert.deepEqual(planPublicSymbols([request, { ...request, age: 2 }, request]), [])
  assert.throws(() => new MicrosoftFile({ ...request, pdbName: 'private.pdb' }, new AbortController().signal))
})

test('原生模块快照只选当前唯一且来自转储的符号身份，拒绝把本地候选或实际 PDB 信息发给服务', () => {
  const nt: NativeModule = {
    id: 'm0', index: 0, name: 'ntoskrnl.exe', moduleName: 'nt', loaded: true, base: '0x1000', end: '0xabd000',
    size: image.sizeOfImage, timestamp: image.timeDateStamp, checksum: 0, symbolType: 'deferred', symbolState: 'deferred',
    attempted: false
  }
  const dump: NativeModule = {
    ...nt, expectedFrom: 'dump', pdbName: request.pdbName, pdbGuid: guid, pdbAge: request.age,
    actualPdbGuid: '1'.repeat(32), actualPdbAge: 7, candidatePdbGuid: '2'.repeat(32),
    candidatePdbPath: 'local-private.pdb', candidatePdbAge: 3
  }
  const ndis = { ...dump, id: 'm1', index: 1, name: 'ndis.sys', moduleName: 'ndis', pdbName: 'ndis.pdb' }
  const empty = { symbols: [], kernel: null }
  const kernel = { ...image, moduleName: 'ntoskrnl.exe' }
  const expected = { ...request, moduleName: kernel.moduleName }
  const network = { ...request, moduleName: 'ndis.sys', pdbName: 'ndis.pdb' }
  assert.deepEqual(planModuleSymbols([ndis, nt]), { symbols: [network], kernel })
  assert.deepEqual(planModuleSymbols([ndis, dump]), { symbols: [expected, network], kernel: null })
  assert.deepEqual(planModuleSymbols([{ ...nt, name: 'ntkrnlmp.exe' }]),
    { symbols: [], kernel: { ...image, moduleName: 'ntkrnlmp.exe' } })
  assert.deepEqual(planModuleSymbols([dump, { ...dump, index: 1, name: 'nt', loaded: false }]),
    { symbols: [expected], kernel: null })
  assert.deepEqual(planModuleSymbols([nt, { ...dump, index: 1, name: 'nt' }]), empty)
  assert.deepEqual(planModuleSymbols([dump, { ...ndis, index: 0 }]), empty)
  assert.deepEqual(planModuleSymbols([ndis, { ...ndis, index: 2, name: 'NDIS.SYS' }]), empty)
  for (const entry of [
    { ...dump, expectedFrom: 'engine' }, { ...dump, expectedFrom: 'image' }, { ...dump, expectedFrom: undefined },
    { ...nt, pdbName: 'private.pdb' }, { ...dump, pdbName: 'private.pdb' }, { ...dump, loaded: false },
    { ...dump, symbolState: 'error' }, { ...dump, symbolState: 'matched' }, { ...dump, index: 5 },
    { ...dump, pdbGuid: '' }, { ...nt, name: 'custom.exe' }, { ...nt, index: -1 }
  ] as const) assert.deepEqual(planModuleSymbols([entry]), empty)
})

test('离线核验支持多页 MSF 目录并同时核对 GUID 与 Age，不采信文件名', async t => {
  const dir = await temporary(t)
  const file = join(dir, 'local-name.pdb')
  const mock = t.mock.method(symbolHttp, 'get', () => { throw new Error('禁止联网') })
  await writeFile(file, syntheticPdb())
  assert.equal(await verifyPdb(file, guid, 15), 'matched')
  assert.equal(await verifyPdb(file, '00112233-4455-6677-8899-aabbccddeeff', 15), 'matched')
  assert.equal(await verifyPdb(file, guid, 14), 'mismatch')
  assert.equal(await verifyPdb(file, '1'.repeat(32), 15), 'mismatch')
  assert.equal(await verifyPdb(file, '', 15), 'invalid')
  assert.equal(await verifyPdb(join(dir, 'missing.pdb'), guid, 15), 'failed')
  for (const offset of [0, 32, 36, 40, 44, 52, 3 * 512, 4 * 512 + 16, 7 * 512, 7 * 512 + 8, 9 * 512]) {
    const data = syntheticPdb()
    data.writeUInt32LE(0xffffffff, offset)
    await writeFile(file, data)
    assert.equal(await verifyPdb(file, guid, 15), 'invalid', '拒绝非法偏移 ' + offset)
  }
  await writeFile(file, syntheticPdb().subarray(0, 5100))
  assert.equal(await verifyPdb(file, guid, 15), 'invalid')
  assert.equal(mock.mock.callCount(), 0)
})

test('未授权、私有模块、无效输入、预先取消均不打开网络与缓存', async t => {
  const cacheDir = await temporary(t)
  const mock = t.mock.method(symbolHttp, 'get', () => { throw new Error('不应发请求') })
  const options = { cacheDir, approved: false }
  assert.equal((await fetchPublicSymbols([request], options))[0]?.status, 'denied')
  assert.equal((await resolvePublicKernelImage(image, options)).status, 'denied')
  assert.equal((await fetchPublicKernelImage(image, request, options)).status, 'denied')
  assert.equal((await resolvePublicKernelImage({ ...image, moduleName: 'ExampleIO.sys' }, { approved: true })).status, 'denied')
  assert.deepEqual(await fetchPublicSymbols([{ ...request, moduleName: 'private.sys' }], { cacheDir, approved: true }), [])
  const cancelled = { cacheDir, approved: true, signal: AbortSignal.abort() }
  assert.equal((await fetchPublicSymbols([request], cancelled))[0]?.status, 'cancelled')
  assert.equal((await resolvePublicKernelImage(image, cancelled)).status, 'cancelled')
  assert.equal((await fetchPublicKernelImage(image, request, cancelled)).status, 'cancelled')
  assert.deepEqual(await readdir(cacheDir), [])
  assert.equal(mock.mock.callCount(), 0)
})

test('只有一跳只读微软 Blob 可用于下载，二次读取只查缓存且重新验身份', async t => {
  const cacheDir = await temporary(t)
  const seen: string[] = []
  const data = syntheticPdb()
  const extra = { ...request, dump: 'private.dmp', absolutePath: 'do-not-forward', apiKey: 'forbidden' }
  const events: PublicSymbolResult[] = []
  t.mock.method(symbolHttp, 'get', async (url: string, _signal: AbortSignal, range?: string) => {
    assert.equal(range, undefined)
    seen.push(url)
    if (seen.length === 1) return response(302, [], { location: blob })
    return response(200, [data.subarray(0, 2700), data.subarray(2700)], { 'content-length': String(data.length) })
  })
  const opts = { approved: true, cacheDir, onProgress: (value: PublicSymbolResult) => events.push(value) }
  const [result] = await fetchPublicSymbols([extra], opts)
  assert.equal(result?.status, 'downloaded')
  assert.equal(result?.source, 'microsoft')
  assert.equal(result?.bytes, data.length)
  const path = join(cacheDir, request.pdbName, key, request.pdbName)
  assert.equal(result?.path, path)
  assert.deepEqual(seen, [msdl + 'ntkrnlmp.pdb/' + key + '/ntkrnlmp.pdb', blob])
  assert.deepEqual(await readFile(path), data)
  assert.deepEqual(await readdir(dirname(path)), [request.pdbName])
  assert.equal((await fetchPublicSymbols([request], opts))[0]?.status, 'cached')
  data.writeUInt32LE(3, 9 * 512 + 8)
  await writeFile(path, data)
  assert.equal((await fetchPublicSymbols([request], opts))[0]?.status, 'mismatch')
  assert.equal(seen.length, 2)
  assert.deepEqual(events.map(item => item.status), ['downloaded', 'cached', 'mismatch'])
  assert.doesNotMatch(JSON.stringify(events), /sample-only|private\.dmp|do-not-forward|forbidden/)
})

test('禁止跨站和多跳，未采信超限、改写、截断、错误版本、网络异常或压缩数据', async t => {
  const cacheDir = await temporary(t)
  const dir = join(cacheDir, request.pdbName, key)
  const forged = syntheticPdb()
  forged.writeUInt32LE(7, 9 * 512 + 8)
  const cases: [() => IncomingMessage, string, number?][] = [
    [() => response(404), 'not-found'], [() => response(403), 'denied'], [() => response(500), 'failed'],
    [() => response(200, [syntheticPdb()], { 'content-length': '134217729' }), 'too-large'],
    [() => response(200, [syntheticPdb()], { 'content-length': '5121' }), 'invalid'],
    [() => response(200, [syntheticPdb()], {}, false), 'invalid'],
    [() => response(200, [syntheticPdb()], { 'content-encoding': 'gzip' }), 'invalid'],
    [() => response(200, [Buffer.alloc(26)]), 'invalid'], [() => response(200, [forged]), 'mismatch'],
    [() => response(302, [], { location: blob }), 'denied', 2],
    [() => { throw new Error('secret-from-response') }, 'failed']
  ]
  for (const location of [
    'https://example.invalid/', 'http://msdl.microsoft.com/', blob.replace('https:', 'http:'),
    blob.replace('.windows.net', '.windows.net.example.invalid'), blob.replace('shard65', 'shard65:445'),
    blob.replace('vsblobprod', 'custom'), blob.replace('sp=r', 'sp=rw'), blob + '&sig=second',
    blob.replace('/b-', '/fake/../b-'), blob + '&unexpected=1'
  ]) cases.push([() => response(302, [], { location }), 'denied'])
  for (const [reply, expected, count = 1] of cases) {
    const mock = t.mock.method(symbolHttp, 'get', async () => reply())
    const [actual] = await fetchPublicSymbols([request], { cacheDir, approved: true })
    assert.equal(actual?.status, expected)
    assert.equal(mock.mock.callCount(), count)
    assert.deepEqual(await readdir(dir), [])
    assert.doesNotMatch(JSON.stringify(actual), /secret-from-response|sample-only/)
    mock.mock.restore()
  }
})

test('缓存中的目录联接和硬链接不能指向越界文件，拒绝 UNC 和路径遍历', async t => {
  const cacheDir = await temporary(t)
  const outside = await temporary(t)
  const mock = t.mock.method(symbolHttp, 'get', () => { throw new Error('禁止联网') })
  const localFile = join(outside, 'private.pdb')
  await writeFile(localFile, syntheticPdb())
  try {
    await symlink(outside, join(cacheDir, 'ntkrnlmp.pdb'), process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error
    t.diagnostic('环境禁止创建目录链接，改测同名非目录项，仍检查硬链接、UNC 与路径遍历')
    await writeFile(join(cacheDir, 'ntkrnlmp.pdb'), 'not-a-directory')
  }
  for (const path of [cacheDir, cacheDir + '/../outside', '\\\\server\\share', 'relative', cacheDir + ';fake']) {
    assert.equal((await fetchPublicSymbols([request], { cacheDir: path, approved: true }))[0]?.status, 'failed')
  }
  const second = await temporary(t)
  const dir = join(second, request.pdbName, key)
  await mkdir(dir, { recursive: true })
  await link(localFile, join(dir, request.pdbName))
  assert.equal((await fetchPublicSymbols([request], { cacheDir: second, approved: true }))[0]?.status, 'failed')
  assert.deepEqual(await readdir(outside), ['private.pdb'])
  assert.equal(mock.mock.callCount(), 0)
})

test('取消和超时均停止当前查询，不保留部分文件；取消后不发起下一项', async t => {
  const cacheDir = await temporary(t)
  const abort = new AbortController()
  let calls = 0
  t.mock.method(symbolHttp, 'get', async (_url: string, signal: AbortSignal) => {
    if (++calls === 1) {
      abort.abort()
      return response(200, [syntheticPdb()])
    }
    await new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('未收到取消信号')), 1500)
      signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason) }, { once: true })
    })
  })
  const ndis = { ...request, moduleName: 'ndis.sys', pdbName: 'ndis.pdb' }
  const cancelled = await fetchPublicSymbols([request, ndis], { cacheDir, approved: true, signal: abort.signal })
  assert.deepEqual(cancelled.map(item => item.status), ['cancelled', 'cancelled'])
  assert.equal(calls, 1)
  assert.equal((await fetchPublicSymbols([request], { cacheDir, approved: true, timeoutMs: 100 }))[0]?.status, 'timeout')
  assert.equal(calls, 2)
  assert.deepEqual(await readdir(join(cacheDir, request.pdbName, key)), [])
})

function syntheticKernelMetadata() {
  const data = Buffer.alloc(65536)
  const pe = 128, optional = pe + 24, section = optional + 240
  data.write('MZ')
  data.writeUInt32LE(pe, 0x3c)
  data.writeUInt32LE(0x4550, pe)
  data.writeUInt16LE(0x8664, pe + 4)
  data.writeUInt16LE(1, pe + 6)
  data.writeUInt32LE(image.timeDateStamp, pe + 8)
  data.writeUInt16LE(240, pe + 20)
  data.writeUInt16LE(0x20b, optional)
  data.writeUInt32LE(image.sizeOfImage, optional + 56)
  data.writeUInt32LE(1024, optional + 60)
  data.writeUInt32LE(73822, optional + 64) // 对下方静态内容预先计算的映像校验值
  data.writeUInt16LE(1, optional + 68)
  data.writeUInt32LE(16, optional + 108)
  data.writeUInt32LE(0x4200, optional + 160)
  data.writeUInt32LE(28, optional + 164)
  data.writeUInt32LE(8192, section + 8)
  data.writeUInt32LE(0x4000, section + 12)
  data.writeUInt32LE(8192, section + 16)
  data.writeUInt32LE(8192, section + 20)
  data.writeUInt32LE(2, 0x2200 + 12)
  data.writeUInt32LE(37, 0x2200 + 16)
  data.writeUInt32LE(0x4300, 0x2200 + 20)
  data.writeUInt32LE(0x2300, 0x2200 + 24)
  data.write('RSDS', 0x2300)
  bytesGuid.copy(data, 0x2304)
  data.writeUInt32LE(15, 0x2314)
  data.write('ntkrnlmp.pdb\0', 0x2318)
  return data
}

function metadataPart(data: Buffer, range: string, etag = '"abc"') {
  const match = /^bytes=(\d+)-(\d+)$/.exec(range)
  assert.ok(match)
  const start = Number(match[1]), end = Number(match[2])
  return response(206, [data.subarray(start, end + 1)], {
    'content-range': 'bytes ' + start + '-' + end + '/' + data.length,
    'content-length': String(end + 1 - start), etag
  })
}

test('内核回退只解析微软映像的三个元数据区间，不自动下载 PDB', async t => {
  const data = syntheticKernelMetadata()
  const seen: string[] = []
  const plan = planPublicKernelImage({ ...image, moduleName: 'NTOSKRNL.EXE' })
  assert.deepEqual(plan, { ...image, moduleName: 'ntoskrnl.exe' })
  assert.deepEqual(planPublicKernelImage({ ...image, moduleName: 'NTKRNLMP.EXE' }), { ...image, moduleName: 'ntkrnlmp.exe' })
  for (const bad of [
    { moduleName: 'ntkrnlmp' }, { moduleName: 'fltmgr.sys' }, { moduleName: '../nt' },
    { timeDateStamp: 0 }, { timeDateStamp: -1 }, { timeDateStamp: 2 ** 32 }, { sizeOfImage: 4096 },
    { sizeOfImage: 0x123456 }, { sizeOfImage: 0x20000000 }
  ]) assert.equal(planPublicKernelImage({ ...image, ...bad }), null)
  t.mock.method(symbolHttp, 'get', async (url: string, _signal: AbortSignal, range: string) => {
    assert.equal(url, msdl + 'ntoskrnl.exe/0123ABCDabc000/ntoskrnl.exe')
    seen.push(range)
    return metadataPart(data, range)
  })
  const result = await resolvePublicKernelImage(image, { approved: true })
  assert.equal(result.status, 'resolved')
  assert.deepEqual(result.request, { ...request, moduleName: 'ntoskrnl.exe' })
  assert.deepEqual(seen, ['bytes=0-8191', 'bytes=8704-8731', 'bytes=8960-8996'])
  assert.equal(result.bytes, 8192 + 28 + 37)
})

test('PE 候选遇到跨版本、非 x64、错误目录、私有 PDB 或不支持精确 Range 时安全停下', async t => {
  for (const [field, value, status] of [
    [128 + 8, 1, 'mismatch'], [152 + 56, 0x111000, 'mismatch'], [128 + 4, 0, 'invalid'],
    [152 + 160, 0xfffffffe, 'invalid'], [152 + 164, 4097, 'invalid'], [0x2200 + 24, 0x2200, 'invalid'],
    [0x2300, 0, 'invalid'], [0x2318, 123, 'invalid'], [0x2314, 0, 'invalid']
  ] as const) {
    const data = syntheticKernelMetadata()
    data.writeUInt32LE(value, field)
    const mock = t.mock.method(symbolHttp, 'get', async (_url: string, _signal: AbortSignal, range: string) => metadataPart(data, range))
    const result = await resolvePublicKernelImage(image, { approved: true })
    assert.equal(result.status, status)
    assert.equal(result.request, undefined)
    assert.ok(mock.mock.callCount() <= 3)
    mock.mock.restore()
  }
  const data = syntheticKernelMetadata()
  const changing = t.mock.method(symbolHttp, 'get', async (_url: string, _signal: AbortSignal, range: string) =>
    metadataPart(data, range, range.includes('=0-') ? '"v1"' : '"v2"'))
  assert.equal((await resolvePublicKernelImage(image, { approved: true })).status, 'mismatch')
  changing.mock.restore()
  const whole = t.mock.method(symbolHttp, 'get', async () => response(200, [data]))
  const rejected = await resolvePublicKernelImage(image, { approved: true })
  assert.equal(rejected.status, 'failed')
  assert.equal(rejected.bytes, 0)
  assert.equal(whole.mock.callCount(), 1)
})

test('完整 PE 仅在另行批准后缓存，文件名与映像键按转储记录保持一致，缓存命中也重验', async t => {
  const cacheDir = await temporary(t)
  const data = syntheticKernelMetadata()
  const opts = { cacheDir, approved: true }
  const seen: string[] = []
  t.mock.method(symbolHttp, 'get', async (url: string, _signal: AbortSignal, range?: string) => {
    assert.equal(range, undefined)
    seen.push(url)
    return response(200, [data.subarray(0, 2000), data.subarray(2000)], { 'content-length': String(data.length) })
  })
  const metadataOnly = new MicrosoftFile(image, new AbortController().signal)
  await assert.rejects(metadataOnly.readFile(async () => undefined))
  for (const mismatch of [
    { ...request, moduleName: 'ntkrnlmp.exe' }, { ...request, moduleName: 'ndis.sys', pdbName: 'ndis.pdb' },
    { ...request, guid: '0'.repeat(32) }, { ...request, pdbName: 'local.pdb' }
  ]) assert.equal((await fetchPublicKernelImage(image, mismatch, opts)).status, 'denied')
  assert.equal((await fetchPublicKernelImage({ ...image, moduleName: 'other.exe' }, request, opts)).status, 'denied')
  assert.deepEqual(seen, [])
  assert.deepEqual(await readdir(cacheDir), [])
  for (const name of ['ntoskrnl.exe', 'ntkrnlmp.exe']) {
    const expected = { ...request, moduleName: name }
    const req = { ...image, moduleName: name }
    const file = join(cacheDir, name, '0123ABCDabc000', name)
    const result = await fetchPublicKernelImage(req, expected, opts)
    assert.equal(result.status, 'downloaded')
    assert.equal(result.path, file)
    assert.equal(result.bytes, data.length)
    assert.equal(result.source, 'microsoft')
    assert.deepEqual(await readFile(file), data)
    assert.deepEqual(await readdir(dirname(file)), [name])
    assert.equal((await fetchPublicKernelImage(req, expected, opts)).status, 'cached')
    assert.equal((await fetchPublicKernelImage(req, { ...expected, age: 3 }, opts)).status, 'mismatch')
    const damaged = Buffer.from(data)
    damaged.writeUInt32LE(0x01020304, 42000)
    await writeFile(file, damaged)
    assert.equal((await fetchPublicKernelImage(req, expected, opts)).status, 'invalid')
    assert.deepEqual(await readFile(file), damaged)
  }
  assert.deepEqual(seen, ['ntoskrnl.exe', 'ntkrnlmp.exe'].map(name => msdl + name + '/0123ABCDabc000/' + name))
})

test('拒收错误 PE 时间戳、映像大小、GUID、Age、截断、越界、无长度和损坏内容', async t => {
  const cacheDir = await temporary(t)
  const directory = join(cacheDir, 'ntoskrnl.exe', '0123ABCDabc000')
  const opts = { cacheDir, approved: true }
  const data = syntheticKernelMetadata()
  for (const [offset, value, status] of [
    [128 + 8, 0x11223344, 'mismatch'], [152 + 56, 0x120000, 'mismatch'], [0x2304, 22, 'mismatch'],
    [0x2314, 2, 'mismatch'], [152 + 64, 0, 'invalid'], [152 + 240 + 16, 0x10000, 'invalid'],
    [40000, 1, 'invalid']
  ] as const) {
    const mutated = Buffer.from(data)
    mutated.writeUInt32LE(value, offset)
    const mock = t.mock.method(symbolHttp, 'get', async () =>
      response(200, [mutated], { 'content-length': String(mutated.length) }))
    const actual = await fetchPublicKernelImage(image, request, opts)
    assert.equal(actual.status, status, '检查偏移 ' + offset)
    assert.equal(actual.path, undefined)
    assert.deepEqual(await readdir(directory), [])
    mock.mock.restore()
  }
  for (const [size, status] of [
    [undefined, 'invalid'], [134217729, 'too-large'], [data.length + 1, 'invalid'], [4096, 'invalid']
  ] as const) {
    const mock = t.mock.method(symbolHttp, 'get', async () => response(200, [data],
      size === undefined ? {} : { 'content-length': String(size) }))
    assert.equal((await fetchPublicKernelImage(image, request, opts)).status, status)
    assert.deepEqual(await readdir(directory), [])
    mock.mock.restore()
  }
})
