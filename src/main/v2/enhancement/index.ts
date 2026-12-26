import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdtemp, open, readdir, realpath, rename, rmdir, unlink } from 'node:fs/promises'
import https from 'node:https'
import type { IncomingMessage } from 'node:http'
import { dirname, extname, join, parse, sep } from 'node:path'
import { inflateRaw } from 'node:zlib'
import { promisify } from 'node:util'
import { checkDirectories, localPath, sameFile } from '../symbol-source/identity'

const ID = 'Microsoft.Debugging.Platform.DbgEng'
const VERSION = '20260319.1511.0'
const PACKAGE = ID + '.' + VERSION + '.nupkg'
const WORKER = 'dump-engine.exe'
const MANIFEST = 'dbgeng-runtime.json'
const LICENSE = 'LICENSE-Microsoft-Windows-SDK.rtf'
const DIA = 'msdia140.dll'
const SYMSRV = 'symsrv.dll'
const inflate = promisify(inflateRaw)

export const enhancementInfo = Object.freeze({
  url: 'https://api.nuget.org/v3-flatcontainer/' + ID.toLowerCase() + '/' + VERSION + '/' + PACKAGE.toLowerCase(),
  license: 'https://aka.ms/WinSDKLicenseURL',
  bytes: 21_999_785,
  sha256: '875678516F9CEED4A1C8B9B106D165106FCAA38723AD7C584C47B95B231600DE'
})

type Fingerprint = { bytes: number; sha256: string }
const BASE: Record<string, Fingerprint> = {
  'dbgcore.dll': { bytes: 305_184, sha256: 'DE03FFB6B1181434C3DB61E7AC63E3383B5732AC8A7D28579A30FF306EF8B8C4' },
  'dbgeng.dll': { bytes: 10_754_072, sha256: '5A2A515F6263C66B0323D8707ABF4B64511A9A34F1F1D3FB1F3C4C17F0BF9CAD' },
  'dbghelp.dll': { bytes: 739_400, sha256: 'ED7323E007E863DD71E7B405E587969F37E5A146BB0FBCBF885031176BCE401D' },
  'dbgmodel.dll': { bytes: 1_198_112, sha256: '313C4D4B0F0FE4A23F0A8979C83FF40E095828ADB4908E1C8869991AEFBE6AC9' },
  [LICENSE]: { bytes: 246_945, sha256: 'DD07EB178E00C6BBA4148457FC00FF77CD4887EB521D504186FE59C9EC8BBE62' }
}
const diaHash = { bytes: 2_293_280, sha256: '3499CF0BF1EE71EE04C197C9376FA8438964B557FC172A861572CAE21ABACD36' }
const symHash = { bytes: 2_017_312, sha256: '26CC026688A94533B780F0508DB23A299198577C94EE4601AD157000278EBC2E' }

export type EngineLocation = { exe: string; dia: boolean }
export type EngineDiscovery = EngineLocation & { warning?: string }
export type EnhancementOptions = {
  approved: boolean
  signal: AbortSignal
  packageFile?: string
  progress?: (bytes: number) => void
}
type LocalBase = { path: string; worker: Fingerprint; dia: boolean }
type StampedFile = { path: string; stat: BigIntStats }
class EnhancementError extends Error {}

function ensure(test: unknown, message: string): asserts test {
  if (!test) throw new EnhancementError(message)
}

function sha(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex').toUpperCase()
}

function equalPath(a: string, b: string) {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

function sharedTree(a: string, b: string) {
  return equalPath(a, b) || equalPath(a.slice(0, b.length + 1), b + sep) || equalPath(b.slice(0, a.length + 1), a + sep)
}

async function directory(path: string, create = false) {
  await checkDirectories(path, create)
  ensure(equalPath(await realpath(path), path), '检测到链接或重定向目录，已拒绝使用该位置')
}

function unchanged(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
}

// 仅从普通、无其他硬链接的本机文件句柄读入。校验的字节也是后面写入独立目录的字节。
async function readLocal(
  path: string, maxBytes: number, expected?: Fingerprint, options?: Pick<EnhancementOptions, 'signal' | 'progress'>
) {
  options?.signal.throwIfAborted()
  const normalized = localPath(path)
  await directory(dirname(normalized))
  const before = await lstat(normalized, { bigint: true })
  ensure(before.isFile() && !before.isSymbolicLink() && before.nlink === 1n &&
    equalPath(await realpath(normalized), normalized), '必须使用未重定向、无硬链接的普通本机文件')
  ensure(before.size > 0 && before.size <= maxBytes && (!expected || before.size === BigInt(expected.bytes)),
    '文件大小与固定版本不符，请检查基础安装或完整原版 NuGet 包')
  const file = await open(normalized, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    ensure(unchanged(before, await file.stat({ bigint: true })), '读取前文件已更换')
    const buffer = Buffer.alloc(Number(before.size))
    for (let position = 0; position < buffer.length;) {
      options?.signal.throwIfAborted()
      const { bytesRead } = await file.read(buffer, position, Math.min(512 * 1024, buffer.length - position), position)
      ensure(bytesRead > 0, '文件读取不完整')
      position += bytesRead
      options?.progress?.(position)
    }
    options?.signal.throwIfAborted()
    await sameFile(file, normalized)
    ensure(unchanged(before, await file.stat({ bigint: true })), '读取过程中文件已变化')
    if (expected) ensure(sha(buffer) === expected.sha256, '文件 SHA-256 不匹配，已拒绝安装或启动')
    return buffer
  } finally {
    await file.close()
  }
}

async function listFiles(path: string, dev = false) {
  await directory(path)
  const names = new Set<string>()
  for (const entry of await readdir(path, { withFileTypes: true })) {
    // 旧开发目录可能存在这个 DbgEng 缺省缓存目录，绝不复制进增强目录。
    if (dev && entry.name === '%LOCALAPPDATA%' && entry.isDirectory() && !entry.isSymbolicLink()) {
      await directory(join(path, entry.name))
      continue
    }
    ensure(!entry.isSymbolicLink() && entry.isFile(), '调试运行目录含有链接或异常目录项')
    if (dev && entry.name === '.gitkeep') continue
    names.add(entry.name)
  }
  return names
}

function exactFiles(actual: Set<string>, expected: string[]) {
  ensure(actual.size === expected.length && expected.every(name => actual.has(name)),
    '调试运行目录缺少文件或包含额外文件，已停止使用')
}

async function verifyMembers(path: string, entries: Record<string, Fingerprint>, signal?: AbortSignal) {
  for (const [name, fingerprint] of Object.entries(entries)) {
    await readLocal(join(path, name), fingerprint.bytes, fingerprint, signal ? { signal } : undefined)
  }
}

async function verifyBase(path: string, signal?: AbortSignal): Promise<LocalBase> {
  const metadata = await readLocal(join(path, MANIFEST), 16_384)
  const manifest = JSON.parse(metadata.toString('utf8').replace(/^\uFEFF/, ''))
  ensure(manifest?.package === ID && manifest.version === VERSION && manifest.architecture === 'x64' &&
    manifest.sha256 === enhancementInfo.sha256 && typeof manifest.workerSha256 === 'string' &&
    /^[0-9a-f]{64}$/i.test(manifest.workerSha256) && Array.isArray(manifest.files) &&
    manifest.files.every((name: unknown) => typeof name === 'string'), '基础调试运行清单无效，请重新安装或重新构建')
  const declared = new Set<string>(manifest.files)
  const dia = declared.has(DIA)
  const sym = declared.has(SYMSRV)
  ensure(!sym || dia, '基础发行目录不应包含额外的符号服务 DLL')
  const expected: Record<string, Fingerprint> = { ...BASE }
  if (dia) expected[DIA] = diaHash
  if (sym) expected[SYMSRV] = symHash
  const names = [WORKER, MANIFEST, ...Object.keys(expected)]
  ensure(declared.size === manifest.files.length, '基础清单存在重复条目')
  exactFiles(declared, names.filter(name => name !== LICENSE && name !== MANIFEST))
  exactFiles(await listFiles(path, dia), names)
  const executable = await readLocal(join(path, WORKER), 64 * 1024 * 1024)
  const worker = { bytes: executable.length, sha256: sha(executable) }
  ensure(worker.sha256 === manifest.workerSha256.toUpperCase(), '本机调试程序与发布清单摘要不符，已拒绝使用')
  await verifyMembers(path, expected, signal)
  exactFiles(await listFiles(path, dia), names)
  return { path, worker, dia }
}

// 打开许可文件本身不依赖可用的调试运行库。传给外部阅读器前仍须核验路径与固定摘要。
export async function verifiedSdkLicense(baseDir: string): Promise<string> {
  try {
    const path = join(localPath(baseDir), LICENSE)
    const expected = BASE[LICENSE]!
    await readLocal(path, expected.bytes, expected)
    return path
  } catch {
    throw new EnhancementError('本机 Windows SDK 许可文件缺失、路径异常或内容已改变，已停止打开')
  }
}

// Windows 不一定已为 RTF 配置默认阅读器。定位前重新验原件，绝不接受外部传入的文件名。
export async function viewSdkLicense(baseDir: string, viewer: {
  openPath(path: string): Promise<string>
  showItemInFolder(path: string): void
}): Promise<string | void> {
  const path = await verifiedSdkLicense(baseDir)
  try {
    if ((await viewer.openPath(path)) === '') return
  } catch {
    // 系统既可能返回错误文字，也可能拒绝打开。不要将系统错误中的私有路径传给界面。
  }
  viewer.showItemInFolder(await verifiedSdkLicense(baseDir))
  return '未能用默认程序打开许可。已请求在资源管理器中定位原件，请选择可信的 RTF 阅读器查看。'
}

function members(worker: Fingerprint): Record<string, Fingerprint> {
  return { ...BASE, [WORKER]: worker, [DIA]: diaHash, [PACKAGE]: enhancementInfo }
}

const enhancementRoot = 'debugger-enhancement'
const versionPath = (base: LocalBase) => join(enhancementRoot, VERSION + '-' + base.worker.sha256)

function target(base: LocalBase, dataDir: string) {
  const data = localPath(dataDir)
  ensure(data !== parse(data).root && !sharedTree(data, base.path), '请使用与安装目录分开的独立本机数据目录')
  return join(data, versionPath(base))
}

async function verifyEnhanced(path: string, base: LocalBase, signal?: AbortSignal): Promise<EngineLocation> {
  const files = members(base.worker)
  exactFiles(await listFiles(path), Object.keys(files))
  await verifyMembers(path, files, signal)
  exactFiles(await listFiles(path), Object.keys(files))
  return { exe: join(path, WORKER), dia: true }
}

async function installed(base: LocalBase, dataDir: string, signal?: AbortSignal): Promise<EngineLocation | null> {
  if (base.dia) return { exe: join(base.path, WORKER), dia: true }
  const path = target(base, dataDir)
  try {
    await directory(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  return verifyEnhanced(path, base, signal)
}

// 信任根是受保护的基础应用安装及随附 worker 清单。每次启动均重新核对实际文件。
async function findEngine(baseDir: string, dataDir: string, allowFallback: boolean): Promise<EngineDiscovery> {
  try {
    const base = await verifyBase(localPath(baseDir))
    const basic = { exe: join(base.path, WORKER), dia: false }
    try {
      return await installed(base, dataDir) ?? basic
    } catch (error) {
      if (!allowFallback || base.dia) throw error
      // 只允许跳过应用数据中的可选组件。基础目录、清单或数据根自身异常均不可降级。
      const folder = dirname(target(base, dataDir))
      await directory(localPath(dataDir))
      let recovery: string
      try {
        await directory(folder)
        recovery = '请退出应用，将应用数据目录中的 ' + versionPath(base) +
          ' 改名留存。重新打开后，可在「设置 → 调试环境」使用微软原包重新安装。'
      } catch {
        recovery = '退出应用后，请联系管理员检查应用数据目录中 ' + enhancementRoot +
          ' 的权限和目录链接。修复后可在「设置 → 调试环境」重新安装。'
      }
      return { ...basic, warning: '开发者增强组件未通过核验，已退回基础调试。请勿运行异常目录中的文件。' + recovery }
    }
  } catch (error) {
    if (error instanceof EnhancementError) throw error
    throw new EnhancementError('无法核验调试运行目录，请检查本机安装、受控目录和读权限')
  }
}

// 严格核验用于验收与诊断。桌面端只有在可明确提示降级时才使用 discoverEngine。
export function locateEngine(baseDir: string, dataDir: string): Promise<EngineLocation> {
  return findEngine(baseDir, dataDir, false)
}

export function discoverEngine(baseDir: string, dataDir: string): Promise<EngineDiscovery> {
  return findEngine(baseDir, dataDir, true)
}

async function download(options: EnhancementOptions): Promise<Buffer> {
  const { signal } = options
  signal.throwIfAborted()
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const request = https.get(enhancementInfo.url, {
      signal, agent: false, rejectUnauthorized: true, minVersion: 'TLSv1.2', maxHeaderSize: 16_384,
      headers: { 'Accept-Encoding': 'identity', 'User-Agent': 'KernelDumpAgent/2' }
    }, resolve)
    request.once('error', reject)
  })
  try {
    const size = response.headers['content-length']
    const encoding = response.headers['content-encoding']
    ensure(response.statusCode === 200 && !response.headers['content-range'] && (!encoding || encoding === 'identity') &&
      (size === undefined || size === String(enhancementInfo.bytes)),
      'NuGet 响应不符合要求，已拒绝重定向、编码、分段或长度不符的下载')
    const bytes = Buffer.alloc(enhancementInfo.bytes)
    let position = 0
    let last = 0
    for await (const chunk of response) {
      signal.throwIfAborted()
      ensure(Buffer.isBuffer(chunk) && position + chunk.length <= bytes.length, '收到超限的 NuGet 包，下载已中止')
      position += chunk.copy(bytes, position)
      if (position - last >= 256 * 1024 || position === bytes.length) {
        last = position
        options.progress?.(position)
      }
    }
    signal.throwIfAborted()
    ensure(response.complete && position === bytes.length, 'NuGet 下载未完成，请检查网络或选用同版本的离线包')
    return bytes
  } finally {
    response.destroy()
  }
}

async function loadPackage(options: EnhancementOptions) {
  const name = options.packageFile
  let archive: Buffer
  if (name === undefined) {
    archive = await download(options)
  } else {
    ensure(typeof name === 'string' && extname(name).toLowerCase() === '.nupkg', '请选择本机完整的原版 .nupkg 文件')
    archive = await readLocal(name, enhancementInfo.bytes, enhancementInfo, options)
  }
  options.signal.throwIfAborted()
  ensure(archive.length === enhancementInfo.bytes && sha(archive) === enhancementInfo.sha256,
    'NuGet 包摘要不匹配，未解压任何文件')

  // 仅适用于上方锁定的完整原版包。忽略 ZIP 内其他路径和条目，绝不使用包内文件名决定输出路径。
  const offset = 12_325_401, start = 12_325_457, end = 13_311_397
  ensure(archive.readUInt32LE(offset) === 0x04034b50 && archive.readUInt16LE(offset + 6) === 0 &&
    archive.readUInt16LE(offset + 8) === 8 && archive.readUInt32LE(offset + 18) === end - start &&
    archive.readUInt32LE(offset + 22) === diaHash.bytes && archive.readUInt16LE(offset + 26) === start - offset - 30 &&
    archive.readUInt16LE(offset + 28) === 0 && archive.toString('utf8', offset + 30, start) === 'content/amd64/msdia140.dll',
    '固定版本的 DIA 条目位置或长度不符')
  const dia = await inflate(archive.subarray(start, end), { maxOutputLength: diaHash.bytes })
  options.signal.throwIfAborted()
  ensure(dia.length === diaHash.bytes && sha(dia) === diaHash.sha256, 'DIA 文件摘要不匹配，未安装')
  return { archive, dia }
}

async function writeMember(path: string, bytes: Buffer, signal: AbortSignal, created: StampedFile[]) {
  signal.throwIfAborted()
  await directory(dirname(path))
  const file = await open(path, 'wx', 0o600)
  try {
    created.push({ path, stat: await file.stat({ bigint: true }) })
    await sameFile(file, path)
    await file.writeFile(bytes, { signal })
    await file.sync()
    await sameFile(file, path)
  } finally {
    await file.close()
  }
}

// 只清除本次创建且仍与原文件句柄身份一致的临时文件。若检测到替换则停止，不递归清理。
async function discard(stage: string, original: BigIntStats, created: StampedFile[]) {
  await directory(stage)
  const current = await lstat(stage, { bigint: true })
  if (original.dev !== current.dev || original.ino !== current.ino) return
  for (const item of created) {
    const stat = await lstat(item.path, { bigint: true })
    if (dirname(item.path) !== stage || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n ||
        stat.ino !== item.stat.ino || stat.dev !== item.stat.dev) return
    await unlink(item.path)
  }
  await rmdir(stage)
}

async function publish(
  base: LocalBase, final: string, options: EnhancementOptions, payload: { archive: Buffer; dia: Buffer }
): Promise<EngineLocation> {
  const { signal } = options
  const root = dirname(final)
  signal.throwIfAborted()
  await directory(root, true)
  const stage = await mkdtemp(join(root, '.install-'))
  const original = await lstat(stage, { bigint: true })
  const created: StampedFile[] = []
  let published = false
  try {
    await writeMember(join(stage, PACKAGE), payload.archive, signal, created)
    await writeMember(join(stage, DIA), payload.dia, signal, created)
    for (const [name, fingerprint] of Object.entries({ ...BASE, [WORKER]: base.worker })) {
      const bytes = await readLocal(join(base.path, name), fingerprint.bytes, fingerprint, { signal })
      await writeMember(join(stage, name), bytes, signal, created)
    }
    await verifyEnhanced(stage, base, signal)
    await directory(root)
    signal.throwIfAborted()
    await rename(stage, final)
    published = true
    return await verifyEnhanced(final, base)
  } finally {
    if (!published) await discard(stage, original, created).catch(() => undefined)
  }
}

const installing = new Set<string>()

// 必须在明确的开发者用途与许可同意后调用。路径和下载源一律由主进程决定。
export async function installEnhancement(
  baseDir: string, dataDir: string, options: EnhancementOptions
): Promise<EngineLocation> {
  ensure(options.approved === true, '请先核对并接受微软许可，并确认本次安装符合授权的研发测试用途')
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(120_000)])
  const request: EnhancementOptions = {
    approved: true, signal, packageFile: options.packageFile, progress: options.progress
  }
  try {
    signal.throwIfAborted()
    const base = await verifyBase(localPath(baseDir), signal)
    const existing = await installed(base, dataDir, signal)
    signal.throwIfAborted()
    if (existing) return existing
    const final = target(base, dataDir)
    const key = final.toLowerCase()
    ensure(!installing.has(key), '该版本正在安装，请等待完成')
    installing.add(key)
    try {
      const payload = await loadPackage(request)
      return await publish(base, final, request, payload)
    } finally {
      installing.delete(key)
    }
  } catch (error) {
    if (signal.aborted) {
      if (signal.reason?.name === 'TimeoutError') throw new EnhancementError('安装超时，请检查网络或选择本机官方包')
      throw new DOMException('已取消调试增强安装', 'AbortError')
    }
    if (error instanceof EnhancementError) throw error
    throw new EnhancementError('安装失败，请检查本机路径、目录权限、磁盘空间或 NuGet 连接')
  }
}
