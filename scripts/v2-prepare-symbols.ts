import type { FileHandle } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { acquire } from '../src/main/v2/symbol-source/cache'
import {
  checkDirectories, checkPdbHandle, localPath, openLocalFile, readAt, sameFile
} from '../src/main/v2/symbol-source/identity'
import { SymbolError } from '../src/main/v2/symbol-source/network'
import { kernelImageKey, pdbKey } from '../src/main/v2/symbol-source/requests'
import { sha } from './eval-lab/schema'
import { assets, project } from './v2-eval/material'

const usage = 'node --import tsx scripts/v2-prepare-symbols.ts [--allow-ms]'
const cache = '.tmp/v2-public-22621'
const image = { moduleName: 'ntoskrnl.exe', timeDateStamp: 0xc90790d6, sizeOfImage: 0x1047000 }
const symbols = { moduleName: image.moduleName, pdbName: 'ntkrnlmp.pdb', guid: 'EE6818EBC82F1F08BA8EBB2FD12196C0', age: 1 }
type Asset = (typeof assets)[number]
type Options = { root?: string; log?: (text: string) => void; signal?: AbortSignal }

// 评测与准备共用摘要。独立约束联网请求，新增评测样本不能静默扩大此命令的联网范围。
function spec(asset: Asset) {
  const [name, key] = asset
  if (name === image.moduleName && key === kernelImageKey(image))
    return { kind: 'kernel' as const, request: image, bytes: 11_986_256 }
  if (name === symbols.pdbName && key === pdbKey(symbols))
    return { kind: 'pdb' as const, request: symbols, bytes: 12_619_776 }
  throw new SymbolError('denied', '材料清单与本命令允许的两个公开标识不一致。')
}

async function verifiedStamp(asset: Asset, file: FileHandle, signal: AbortSignal) {
  signal.throwIfAborted()
  const { bytes, kind } = spec(asset)
  const before = await file.stat({ bigint: true })
  if (before.size !== BigInt(bytes) || sha(await readAt(file, 0, bytes)) !== asset[2])
    throw new SymbolError('mismatch', asset[0] + ' 大小或 SHA-256 不符。已停止，不覆盖现有文件。')
  if (kind === 'pdb' && await checkPdbHandle(file, symbols.guid, symbols.age, bytes, signal) !== 'matched')
    throw new SymbolError('mismatch', 'PDB 的 GUID 或 DBI Age 不符。')
  const after = await file.stat({ bigint: true })
  if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs)
    throw new SymbolError('mismatch', '材料在核验期间发生了变化。')
  signal.throwIfAborted()
  return [after.dev, after.ino, after.size, after.mtimeNs, after.ctimeNs].join('/')
}

// 缺失仅代表固定路径不存在。目录联接、硬链接、内容漂移和权限问题均停止，不触发“自动修复”。
async function inspect(cacheDir: string, asset: Asset, signal: AbortSignal) {
  const [name, key] = asset
  const path = join(cacheDir, name, key, name)
  const file = await openLocalFile(path, spec(asset).kind).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  })
  if (!file) return
  try {
    const stamp = await verifiedStamp(asset, file, signal)
    await checkDirectories(dirname(path))
    await sameFile(file, path)
    return stamp
  } finally {
    await file.close()
  }
}

// root 只用于离线单测的临时工作区。正式入口固定为脚本所在项目，不解析用户路径或 URL。
export async function prepareSymbols(args: readonly string[], options: Options = {}) {
  const log = options.log ?? console.log
  const consent = args.length === 1 && args[0] === '--allow-ms'
  if (args.length === 1 && args[0] === '--help') {
    log(usage)
    log('无参数仅离线核验。--allow-ms 仅允许从微软公开符号服务取回缺少的两份固定材料。')
    return 0
  }
  if (args.length && !consent) {
    log('参数无效，未发起请求。用法 ' + usage)
    return 2
  }
  const signal = options.signal ?? new AbortController().signal
  try {
    signal.throwIfAborted()
    const root = localPath(options.root ?? project)
    await checkDirectories(root)
    const directory = join(root, cache)
    log('Windows 10.0.22621.382 · ' + cache + (consent ? ' · 仅补齐缺失的固定材料' : ' · 离线只读'))
    const missing: Asset[] = []
    const stamps = new Map<Asset, string>()
    for (const asset of assets) {
      const stamp = await inspect(directory, asset, signal)
      if (stamp) stamps.set(asset, stamp)
      else missing.push(asset)
      log((stamp ? '已核验 ' : '缺少 ') + asset[0] + ' · SHA-256 ' + asset[2])
    }
    if (!missing.length) {
      log('两份材料核验通过，未发起请求。实际加载和类型可用性须由调试器另行验证。')
      return 0
    }
    if (!consent) {
      log('未创建目录或下载。若同意向微软请求缺失的公开文件，可运行 ' + usage.replace('[--allow-ms]', '--allow-ms'))
      return 1
    }
    log('即将向 msdl.microsoft.com 发起以下 HTTPS GET 请求。每份仅接受微软返回的一次只读 Blob 重定向。')
    log('服务端可见来源 IP、KernelDumpAgent/2 和公开文件标识。不会上传转储、私有符号、配置或本机路径。')
    for (const [name, key] of missing) log('https://msdl.microsoft.com/download/symbols/' + name + '/' + key + '/' + name)
    for (const asset of missing) {
      signal.throwIfAborted()
      // 复用生产服务的受限网络与独占发布。临时文件通过固定摘要核验后才可成为正式缓存。
      const result = await acquire(spec(asset).request, { cacheDir: directory, approved: true, signal }, async (file, active) => {
        await verifiedStamp(asset, file, active)
      })
      if (result.status === 'cached') throw new SymbolError('mismatch', '目标在核验后出现，请停止其他写入并重新离线核验。')
      if (result.status !== 'downloaded') throw new SymbolError('failed', asset[0] + ' 未能准备。' + result.detail)
      log('已下载并验证 ' + asset[0] + ' · ' + result.bytes + ' 字节')
    }
    for (const asset of assets) {
      const stamp = await inspect(directory, asset, signal)
      if (!stamp || (stamps.has(asset) && stamps.get(asset) !== stamp))
        throw new SymbolError('mismatch', '材料在准备期间发生变化，请重新离线核验。')
    }
    log('两份材料核验通过。实际加载和类型可用性须由调试器另行验证。')
    return 0
  } catch (error) {
    if (signal.aborted) { log('已停止准备公开材料。'); return 130 }
    // 不打印本机路径、底层异常或重定向签名。
    log(error instanceof SymbolError ? error.message : '无法安全核验公开缓存，请确认本机普通目录、独立文件及访问权限。')
    return 1
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const controller = new AbortController()
  const cancel = () => controller.abort()
  process.once('SIGINT', cancel)
  try {
    process.exitCode = await prepareSymbols(process.argv.slice(2), { signal: controller.signal })
  } finally {
    process.removeListener('SIGINT', cancel)
  }
}
