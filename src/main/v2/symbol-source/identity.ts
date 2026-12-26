import { constants } from 'node:fs'
import { lstat, mkdir, open, type FileHandle } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from 'node:path'

export type PdbVerification = 'matched' | 'mismatch' | 'invalid' | 'too-large' | 'failed'
export const MAX_PUBLIC_PDB_BYTES = 128 * 1024 * 1024
const MAX_LOCAL_PDB_BYTES = 1024 * 1024 * 1024
const MSF_MAGIC = Buffer.from('Microsoft C/C++ MSF 7.00\r\n\x1aDS\0\0\0', 'latin1')

export function canonicalGuid(value: string): string | null {
  if (typeof value !== 'string' || value.length > 38) return null
  let raw = value
  if (raw.startsWith('{') && raw.endsWith('}')) raw = raw.slice(1, -1)
  if (!/^(?:[\da-f]{32}|[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})$/i.test(raw)) return null
  const guid = raw.replaceAll('-', '').toUpperCase()
  return /^0{32}$/.test(guid) ? null : guid
}

export function validAge(value: number): boolean {
  return Number.isInteger(value) && value > 0 && value <= 0xffffffff
}

// GUID 的前 3 个成员使用小端序，后 8 个字节保留原始顺序。
export function readGuid(buffer: Buffer, offset: number): string {
  return (buffer.readUInt32LE(offset).toString(16).padStart(8, '0') +
    buffer.readUInt16LE(offset + 4).toString(16).padStart(4, '0') +
    buffer.readUInt16LE(offset + 6).toString(16).padStart(4, '0') +
    buffer.toString('hex', offset + 8, offset + 16)).toUpperCase()
}

// 只接受应用生成或用户明确选择的绝对路径。逐段校验是为了拒绝缓存下的目录联接。
export function localPath(value: string): string {
  if (!isAbsolute(value) || /[\x00-\x1f;*?<>|"]/.test(value) || /^(?:\\\\|\/\/)/.test(value) ||
      value.split(/[\\/]/).some(part => part === '..' || /[. ]$/.test(part)) ||
      (process.platform === 'win32' && (!/^[a-z]:[\\/]/i.test(value) || value.slice(2).includes(':') ||
        value.split(/[\\/]/).some(part => /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))))) {
    throw new Error('需要本机普通绝对路径')
  }
  return resolve(value)
}

export async function checkDirectories(path: string, create = false): Promise<void> {
  const normalized = localPath(path)
  let part = parse(normalized).root
  for (const name of normalized.slice(part.length).split(sep)) {
    if (!name) continue
    part = join(part, name)
    let entry
    try {
      entry = await lstat(part)
    } catch (error) {
      if (!create || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      try {
        await mkdir(part, { mode: 0o700 })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
      entry = await lstat(part)
    }
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('目录不是普通目录')
  }
}

export async function openLocalFile(path: string, kind: 'pdb' | 'kernel'): Promise<FileHandle> {
  const normalized = localPath(path)
  const name = basename(normalized)
  if (kind === 'pdb' ? !/\.pdb$/i.test(name) : !/^(ntoskrnl|ntkrnlmp)\.exe$/.test(name)) {
    throw new Error('不支持此类符号或映像文件')
  }
  await checkDirectories(dirname(normalized))
  const entry = await lstat(normalized, { bigint: true })
  if (!entry.isFile() || entry.isSymbolicLink() || entry.nlink !== 1n) throw new Error('不是独立的普通符号文件')
  const handle = await open(normalized, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const active = await handle.stat({ bigint: true })
    if (entry.dev !== active.dev || entry.ino !== active.ino) throw new Error('打开时文件已变化')
    await sameFile(handle, normalized)
    return handle
  } catch (error) {
    await handle.close()
    throw error
  }
}

export async function sameFile(file: FileHandle, path: string, expectedLinks = 1n): Promise<void> {
  const [entry, active] = await Promise.all([lstat(path, { bigint: true }), file.stat({ bigint: true })])
  if (!active.isFile() || !entry.isFile() || entry.isSymbolicLink() || entry.nlink !== expectedLinks ||
      entry.dev !== active.dev || entry.ino !== active.ino) throw new Error('符号文件已被替换')
}

export async function readAt(file: FileHandle, offset: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length)
  let done = 0
  while (done < length) {
    const { bytesRead } = await file.read(buffer, done, length - done, offset + done)
    if (!bytesRead) throw new Error('未能完整读取符号文件')
    done += bytesRead
  }
  return buffer
}

// MSF 7.0 的流目录允许不连续页。只解析目录、#1 PDB 信息和 #3 DBI 头，不加载符号代码或取源。
export async function checkPdbHandle(
  file: FileHandle, guid: string, age: number, limit = MAX_PUBLIC_PDB_BYTES, signal?: AbortSignal
): Promise<PdbVerification> {
  const expected = canonicalGuid(guid)
  if (!expected || !validAge(age)) return 'invalid'
  signal?.throwIfAborted()
  const before = await file.stat({ bigint: true })
  const length = Number(before.size)
  if (!before.isFile() || length < 56) return 'invalid'
  if (length > limit) return 'too-large'
  const header = await readAt(file, 0, 56)
  if (!header.subarray(0, 32).equals(MSF_MAGIC)) return 'invalid'
  const blockSize = header.readUInt32LE(32)
  const freeMap = header.readUInt32LE(36)
  const blocks = header.readUInt32LE(40)
  const directorySize = header.readUInt32LE(44)
  const map = header.readUInt32LE(52)
  if (![512, 1024, 2048, 4096].includes(blockSize) || (freeMap !== 1 && freeMap !== 2) ||
      blocks * blockSize !== length || directorySize < 16 || directorySize % 4 !== 0 ||
      directorySize > Math.min(length, blockSize * blockSize / 4)) return 'invalid'

  const used = new Uint8Array(blocks)
  function reserve(block: number): boolean {
    if (!block || block >= blocks || block % blockSize === 1 || block % blockSize === 2 || used[block]) return false
    used[block] = 1
    return true
  }
  if (!reserve(map)) return 'invalid'
  const pageCount = Math.ceil(directorySize / blockSize)
  const pageMap = await readAt(file, map * blockSize, pageCount * 4)
  const directory = Buffer.alloc(directorySize)
  for (let i = 0; i < pageCount; i++) {
    signal?.throwIfAborted()
    const page = pageMap.readUInt32LE(i * 4)
    if (!reserve(page)) return 'invalid'
    const size = Math.min(blockSize, directorySize - i * blockSize)
    const data = await readAt(file, page * blockSize, size)
    data.copy(directory, i * blockSize)
  }

  const count = directory.readUInt32LE(0)
  let cursor = 4 + count * 4
  if (count < 2 || cursor + 4 > directorySize) return 'invalid'
  let infoPage = 0, dbiPage = 0
  for (let i = 0; i < count; i++) {
    const streamSize = directory.readUInt32LE(4 + i * 4)
    if (streamSize === 0xffffffff) continue
    if (i === 1 && streamSize < 28) return 'invalid'
    if (i === 3 && streamSize > 0 && streamSize < 64) return 'invalid'
    const pages = Math.ceil(streamSize / blockSize)
    if (cursor + pages * 4 > directorySize) return 'invalid'
    for (let j = 0; j < pages; j++, cursor += 4) {
      const page = directory.readUInt32LE(cursor)
      if (!reserve(page)) return 'invalid'
      if (i === 1 && j === 0) infoPage = page
      if (i === 3 && j === 0) dbiPage = page
    }
  }
  if (cursor !== directorySize || !infoPage) return 'invalid'
  signal?.throwIfAborted()
  const info = await readAt(file, infoPage * blockSize, 28)
  if (![20000404, 20030901, 20091201, 20140508].includes(info.readUInt32LE(0))) return 'invalid'
  const dbi = dbiPage ? await readAt(file, dbiPage * blockSize, 12) : null
  if (dbi && (dbi.readInt32LE(0) !== -1 || dbi.readUInt32LE(4) < 19990903)) return 'invalid'
  const after = await file.stat({ bigint: true })
  if (after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) return 'failed'
  const actualGuid = readGuid(info, 12)
  const infoAge = info.readUInt32LE(8)
  const dbiAge = dbi?.readUInt32LE(8)
  if (!canonicalGuid(actualGuid) || !validAge(infoAge)) return 'invalid'
  // 公共 PDB 的信息流 Age 可能比 PE 的 Age 大。参照 Microsoft PDB1::OpenValidate4，
  // DBI 的非零 Age 必须精确匹配。在没有可用 DBI Age 时保守要求信息流本身精确匹配。
  return actualGuid === expected && infoAge >= age && (dbiAge || infoAge) === age ? 'matched' : 'mismatch'
}

export async function verifyPdb(path: string, guid: string, age: number): Promise<PdbVerification> {
  if (!canonicalGuid(guid) || !validAge(age)) return 'invalid'
  try {
    const file = await openLocalFile(path, 'pdb')
    try {
      const status = await checkPdbHandle(file, guid, age, MAX_LOCAL_PDB_BYTES)
      await sameFile(file, path)
      return status
    } finally {
      await file.close()
    }
  } catch {
    return 'failed'
  }
}
