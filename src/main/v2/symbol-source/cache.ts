import { randomUUID } from 'node:crypto'
import { link, open, unlink, type FileHandle } from 'node:fs/promises'
import { dirname, join, parse } from 'node:path'
import { localTarget } from '../files'
import { checkDirectories, localPath, openLocalFile, sameFile } from './identity'
import { failure, MicrosoftFile, requestSignal, SymbolError, type FetchFailure, type NetworkConsent, type Source } from './network'
import { kernelImageKey, pdbKey, type PublicKernelImageRequest, type PublicSymbolRequest } from './requests'

type PublicFile = PublicSymbolRequest | PublicKernelImageRequest
type Verify = (file: FileHandle, signal: AbortSignal) => Promise<void>
export type CacheOptions = NetworkConsent & { cacheDir: string }

export type CacheResult = {
  status: 'downloaded' | 'cached' | FetchFailure
  source: Source
  bytes: number
  path?: string
  detail: string
}

async function cachedBytes(
  path: string, kind: 'kernel' | 'pdb', signal: AbortSignal, verify: Verify
): Promise<number | null> {
  const file = await openLocalFile(path, kind).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  })
  if (!file) return null
  try {
    await verify(file, signal)
    await checkDirectories(dirname(path))
    await sameFile(file, path)
    signal.throwIfAborted()
    return (await file.stat()).size
  } finally {
    await file.close()
  }
}

async function download(
  target: string, network: MicrosoftFile, signal: AbortSignal, verify: Verify
): Promise<void> {
  const directory = dirname(target)
  const tmp = join(directory, '.' + randomUUID() + '.part')
  await localTarget(tmp, 'file-or-new')
  signal.throwIfAborted()
  const file = await open(tmp, 'wx+', 0o600)
  let published = false
  try {
    await checkDirectories(directory)
    await sameFile(file, tmp)
    await network.readFile(async chunk => {
      let done = 0
      while (done < chunk.length) {
        signal.throwIfAborted()
        const { bytesWritten } = await file.write(chunk, done, chunk.length - done)
        if (!bytesWritten) throw new SymbolError('failed', '公共符号缓存写入失败')
        done += bytesWritten
      }
    })
    await file.sync()
    await verify(file, signal)
    await checkDirectories(directory)
    await sameFile(file, tmp)
    signal.throwIfAborted()
    // 原子、排他发布。另一个请求若已完成同一键，交由调用方重验；绝不覆盖已有私有或旧文件。
    await localTarget(target, 'file-or-new')
    signal.throwIfAborted()
    await link(tmp, target)
    published = true
  } finally {
    try {
      await checkDirectories(directory)
      await sameFile(file, tmp, published ? 2n : 1n)
      await unlink(tmp)
    } finally {
      await file.close()
    }
  }
}

export async function acquire(request: PublicFile, options: CacheOptions, verify: Verify): Promise<CacheResult> {
  if (options.approved !== true) {
    return { status: 'denied', source: 'none', bytes: 0, detail: '本次微软公共文件请求未经授权' }
  }
  const signal = requestSignal(options)
  let source: Source = 'none'
  let network: MicrosoftFile | undefined
  try {
    signal.throwIfAborted()
    const root = localPath(options.cacheDir)
    if (root === parse(root).root) throw new SymbolError('denied', '请使用独立的本机公共符号缓存')
    const kind = 'pdbName' in request ? 'pdb' : 'kernel'
    const name = 'pdbName' in request ? request.pdbName : request.moduleName
    const key = 'pdbName' in request ? pdbKey(request) : kernelImageKey(request)
    const directory = join(root, name, key)
    const path = join(directory, name)
    // 网络构造器再验证一次名称和标识。未经授权的目标不允许创建本机目录。
    network = new MicrosoftFile(request, signal, kind)
    source = 'cache'
    await localTarget(path, 'file-or-new')
    signal.throwIfAborted()
    await checkDirectories(directory, true)
    const existing = await cachedBytes(path, kind, signal, verify)
    if (existing !== null) {
      return { status: 'cached', source, bytes: existing, path,
        detail: '本机缓存的文件标识核验通过。原始下载来源未知，需由调试器确认实际使用' }
    }
    signal.throwIfAborted()
    source = 'microsoft'
    try {
      await download(path, network, signal, verify)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      source = 'cache'
    }
    const bytes = await cachedBytes(path, kind, signal, verify)
    if (bytes === null) throw new SymbolError('failed', '写入后未能重新打开符号文件')
    return { status: source === 'cache' ? 'cached' : 'downloaded', source, bytes, path,
      detail: '文件标识核验通过，仍需由调试器确认实际使用与可用信息' }
  } catch (error) {
    return { ...failure(error, signal), source, bytes: network?.bytes ?? 0 }
  }
}
