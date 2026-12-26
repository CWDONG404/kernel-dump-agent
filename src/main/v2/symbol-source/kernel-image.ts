import type { FileHandle } from 'node:fs/promises'
import { acquire, type CacheOptions, type CacheResult } from './cache'
import { readAt, readGuid } from './identity'
import { failure, MAX_PE_BYTES, MicrosoftFile, requestSignal, SymbolError, type FetchFailure, type NetworkConsent } from './network'
import {
  planPublicKernelImage, planPublicSymbols, type PublicKernelImageRequest, type PublicSymbolRequest
} from './requests'

export type PublicKernelImageResult = {
  status: 'resolved' | FetchFailure
  source: 'none' | 'microsoft'
  bytes: number
  detail: string
  request?: PublicSymbolRequest
}

const HEADER_BYTES = 8192
const MAX_DEBUG_DIRECTORY = 4096
const MAX_CODEVIEW = 1024
type ImageReader = {
  readonly fileSize: number | undefined
  readRange: (offset: number, length: number) => Promise<Buffer>
}

function expectValid(condition: unknown): asserts condition {
  if (!condition) throw new SymbolError('invalid', '公共内核映像缺少可核验的 x64 PE 或唯一 RSDS 记录')
}

async function identifyKernel(file: ImageReader, image: PublicKernelImageRequest) {
  // 元数据预览和本机文件复用同一解析器。仅元数据请求时，网络层拒收完整映像。
  const header = await file.readRange(0, HEADER_BYTES)
  const fileSize = file.fileSize
  expectValid(fileSize && fileSize >= HEADER_BYTES && fileSize <= MAX_PE_BYTES)
  const pe = header.readUInt32LE(0x3c)
  expectValid(header.readUInt16LE(0) === 0x5a4d && pe >= 64 && pe % 4 === 0 && pe + 24 <= header.length &&
    header.readUInt32LE(pe) === 0x4550 && header.readUInt16LE(pe + 4) === 0x8664)
  const sections = header.readUInt16LE(pe + 6)
  const optional = pe + 24
  const length = header.readUInt16LE(pe + 20)
  const table = optional + length
  expectValid(sections > 0 && sections <= 96 && length >= 112 + 7 * 8 && table + sections * 40 <= header.length &&
    header.readUInt16LE(optional) === 0x20b && header.readUInt16LE(optional + 68) === 1 &&
    header.readUInt32LE(optional + 108) >= 7 && header.readUInt32LE(optional + 108) * 8 + 112 <= length)
  const headerSize = header.readUInt32LE(optional + 60)
  expectValid(headerSize >= table + sections * 40 && headerSize <= header.length)
  if (header.readUInt32LE(pe + 8) !== image.timeDateStamp || header.readUInt32LE(optional + 56) !== image.sizeOfImage) {
    throw new SymbolError('mismatch', '公共内核映像的时间戳或映像大小与转储不符')
  }
  // 验证所有节在文件和映像中的边界，包括当前读取未触及的节。
  let endRva = headerSize
  const occupied: { start: number; end: number }[] = []
  for (let i = 0; i < sections; i++) {
    const section = table + i * 40
    const virtualSize = header.readUInt32LE(section + 8)
    const virtualAddress = header.readUInt32LE(section + 12)
    const rawSize = header.readUInt32LE(section + 16)
    const start = header.readUInt32LE(section + 20)
    expectValid(virtualAddress >= endRva && virtualAddress + Math.max(virtualSize, rawSize) <= image.sizeOfImage)
    endRva = virtualAddress + Math.max(virtualSize, rawSize)
    if (!rawSize) continue
    const end = start + rawSize
    expectValid(start >= headerSize && end <= fileSize && !occupied.some(s => s.start < end && start < s.end))
    occupied.push({ start, end })
  }

  function fileOffset(rva: number, size: number) {
    expectValid(rva >= headerSize && rva + size <= image.sizeOfImage)
    let found: number | undefined
    for (let i = 0; i < sections; i++) {
      const section = table + i * 40
      const virtualSize = header.readUInt32LE(section + 8)
      const virtualAddress = header.readUInt32LE(section + 12)
      const rawSize = header.readUInt32LE(section + 16)
      const rawAddress = header.readUInt32LE(section + 20)
      const delta = rva - virtualAddress
      if (delta < 0 || delta >= Math.max(virtualSize, rawSize)) continue
      expectValid(found === undefined && rawAddress >= headerSize && delta + size <= rawSize &&
        (!virtualSize || delta + size <= virtualSize) && rawAddress + rawSize <= MAX_PE_BYTES)
      found = rawAddress + delta
    }
    expectValid(found !== undefined)
    return found
  }

  const debug = optional + 112 + 6 * 8
  const debugLength = header.readUInt32LE(debug + 4)
  expectValid(debugLength > 0 && debugLength <= MAX_DEBUG_DIRECTORY && debugLength % 28 === 0)
  const directoryOffset = fileOffset(header.readUInt32LE(debug), debugLength)
  const entries = await file.readRange(directoryOffset, debugLength)
  let cv: { offset: number; size: number } | undefined
  for (let i = 0; i < entries.length; i += 28) {
    if (entries.readUInt32LE(i + 12) !== 2) continue
    const size = entries.readUInt32LE(i + 16)
    const offset = entries.readUInt32LE(i + 24)
    expectValid(!cv && size > 24 && size <= MAX_CODEVIEW && entries.readUInt16LE(i + 10) !== 0x504d &&
      fileOffset(entries.readUInt32LE(i + 20), size) === offset &&
      (offset >= directoryOffset + debugLength || offset + size <= directoryOffset))
    cv = { offset, size }
  }
  expectValid(cv)
  const codeView = await file.readRange(cv.offset, cv.size)
  const nul = codeView.indexOf(0, 24)
  expectValid(codeView.readUInt32LE(0) === 0x53445352 && nul > 24 && codeView.subarray(nul).every(byte => byte === 0))
  const [request] = planPublicSymbols([{
    moduleName: image.moduleName, pdbName: codeView.toString('latin1', 24, nul),
    guid: readGuid(codeView, 4), age: codeView.readUInt32LE(20)
  }])
  expectValid(request)
  return { request, checksumOffset: optional + 64, checksum: header.readUInt32LE(optional + 64) }
}

// 时间戳与 SizeOfImage 仅生成候选键，不替代转储自己的 CodeView 或引擎的实载核验。
export async function resolvePublicKernelImage(
  request: PublicKernelImageRequest, options: NetworkConsent
): Promise<PublicKernelImageResult> {
  const image = planPublicKernelImage(request)
  if (!image || options.approved !== true) {
    return { status: 'denied', source: 'none', bytes: 0, detail: '缺少公开内核映像标识或本次查询授权' }
  }
  const signal = requestSignal(options)
  let source: 'none' | 'microsoft' = 'none'
  const file = new MicrosoftFile(image, signal)
  try {
    signal.throwIfAborted()
    source = 'microsoft'
    const { request: candidate } = await identifyKernel(file, image)
    return {
      status: 'resolved', source, bytes: file.bytes, request: candidate,
      detail: '已从同时间戳和大小的微软公共映像取得候选 PDB 标识，下载与实际加载仍须另行核验'
    }
  } catch (error) {
    return { ...failure(error, signal), source, bytes: file.bytes }
  }
}

// 校验完整 PE 的标准加和校验值，排除非元数据区域损坏。此值不构成签名验证。
async function verifyChecksum(
  file: FileHandle, size: number, checksumOffset: number, expected: number, signal: AbortSignal
) {
  expectValid(expected !== 0)
  let sum = 0
  const step = 256 * 1024
  for (let offset = 0; offset < size; offset += step) {
    signal.throwIfAborted()
    const part = await readAt(file, offset, Math.min(step, size - offset))
    if (offset === 0) part.writeUInt32LE(0, checksumOffset)
    for (let i = 0; i + 1 < part.length; i += 2) sum += part.readUInt16LE(i)
    if (part.length % 2) sum += part.readUInt8(part.length - 1)
    while (sum > 0xffff) sum = (sum & 0xffff) + Math.floor(sum / 65536)
  }
  if (size + sum !== expected) throw new SymbolError('invalid', '完整映像的 PE 校验值不符，未采用该文件')
}

export type PublicKernelCacheResult = CacheResult

// 只有用户单独同意缓存完整映像，且前一步提供了对应 PDB 标识时，才允许该操作。
// 调试器只将该文件作为离线映像数据读取。这里不创建子进程、不加载模块、不申请执行权限。
export async function fetchPublicKernelImage(
  request: PublicKernelImageRequest, expected: PublicSymbolRequest, options: CacheOptions
): Promise<PublicKernelCacheResult> {
  const image = planPublicKernelImage(request)
  const [pdb] = planPublicSymbols([expected])
  if (!image || !pdb || pdb.pdbName !== 'ntkrnlmp.pdb' ||
      planPublicKernelImage({ ...image, moduleName: pdb.moduleName })?.moduleName !== image.moduleName ||
      options.approved !== true) {
    return { status: 'denied', source: 'none', bytes: 0, detail: '缺少一致的内核和 PDB 标识，或未单独授权缓存完整内核映像' }
  }
  return acquire(image, options, async (file, signal) => {
    const before = await file.stat({ bigint: true })
    const fileSize = Number(before.size)
    if (fileSize > MAX_PE_BYTES) throw new SymbolError('too-large', '内核映像超过大小限制')
    expectValid(fileSize >= HEADER_BYTES)
    const { request: actual, checksumOffset, checksum } = await identifyKernel({
      fileSize,
      readRange: (offset, length) => {
        signal.throwIfAborted()
        expectValid(offset >= 0 && length > 0 && length <= HEADER_BYTES && offset + length <= fileSize)
        return readAt(file, offset, length)
      }
    }, image)
    if (actual.pdbName !== pdb.pdbName || actual.guid !== pdb.guid || actual.age !== pdb.age) {
      throw new SymbolError('mismatch', '内核映像中的 RSDS 与授权的 PDB 标识不一致')
    }
    await verifyChecksum(file, fileSize, checksumOffset, checksum, signal)
    const after = await file.stat({ bigint: true })
    if (before.size !== after.size || before.ctimeNs !== after.ctimeNs || before.mtimeNs !== after.mtimeNs) {
      throw new SymbolError('failed', '核验过程中内核映像已发生变化')
    }
  })
}
