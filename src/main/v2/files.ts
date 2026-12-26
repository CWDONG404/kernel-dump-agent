import { createHash } from 'node:crypto'
import { open, realpath, stat } from 'node:fs/promises'
import { basename, extname, resolve } from 'node:path'

export type FileIdentity = { path: string; name: string; bytes: number; modified: number; stamp: string; sha256: string }

// 不把可控路径直接拼进调试命令。禁止 UNC、ADS、设备路径和符号服务语法。
export function filePath(value: string, symbol = false) {
  if (!value || /[\u0000-\u001f]/.test(value) || (symbol && /[;*]/.test(value)) ||
    (process.platform === 'win32' && (!/^[a-z]:[\\/]/i.test(value) || value.slice(2).includes(':')))) {
    throw new Error(symbol ? '符号目录必须为本机绝对路径，不得含星号或分号' : '请选择本机磁盘上的常规文件')
  }
  return resolve(value)
}

export async function localDirectory(path: string) {
  const canonical = filePath(await realpath(filePath(path, true)), true)
  if (!(await stat(canonical)).isDirectory()) throw new Error('符号目录不存在')
  return canonical
}

const stamp = (data: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
  [data.dev, data.ino, data.size, data.mtimeNs, data.ctimeNs].join('/')

export async function verifyStamp(file: FileIdentity) {
  const now = await stat(file.path, { bigint: true })
  if (stamp(now) !== file.stamp) throw new Error('原文件已移动或改变，已中止调查。请重新关联原件或新建案件。')
}

export async function inspect(path: string): Promise<FileIdentity> {
  const target = filePath(await realpath(filePath(path)))
  if (extname(target).toLowerCase() !== '.dmp') throw new Error('目前仅支持 .dmp 转储')
  const handle = await open(target, 'r')
  try {
    const data = await handle.stat({ bigint: true })
    if (!data.isFile() || data.size < 32) throw new Error('文件为空、太短或不是常规转储')
    const buf = Buffer.alloc(8)
    await handle.read(buf, 0, buf.length, 0)
    const signature = buf.toString('latin1')
    if (signature === 'PAGEDUMP') throw new Error('这是 32 位内核转储，请选择 Windows x64 转储')
    if (signature !== 'PAGEDU64' && !signature.startsWith('MDMP')) throw new Error('文件头不属于支持的 Windows 转储')
    return { path: target, name: basename(target), bytes: Number(data.size), modified: Number(data.mtimeMs), stamp: stamp(data), sha256: '' }
  } finally {
    await handle.close()
  }
}

export async function hashFile(file: FileIdentity, signal: AbortSignal, progress?: (read: number) => void) {
  signal.throwIfAborted()
  const source = await open(file.path, 'r')
  try {
    const sha = createHash('sha256')
    let bytes = 0
    if (stamp(await source.stat({ bigint: true })) !== file.stamp) throw new Error('打开前文件已被替换')
    const stream = source.createReadStream({ autoClose: false, signal, highWaterMark: 4 * 1024 * 1024 })
    for await (const chunk of stream) {
      signal.throwIfAborted()
      sha.update(chunk)
      bytes += chunk.length
      progress?.(bytes)
    }
    signal.throwIfAborted()
    await verifyStamp(file)
    if (bytes !== file.bytes) throw new Error('转储读取不完整，不能确认内容身份')
    const digest = sha.digest('hex')
    if (file.sha256 && file.sha256 !== digest) throw new Error('所选文件与案件不符，已保留原记录')
    return digest
  } finally {
    await source.close()
  }
}
