import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, open } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, parse, resolve, sep } from 'node:path'

export type FileIdentity = { path: string; name: string; bytes: number; modified: number; stamp: string; sha256: string }

type PathKind = 'file' | 'directory' | 'file-or-new' | 'directory-or-new'
export type PathProbe = (path: string, kind: PathKind) => Promise<boolean>
const unavailable = '本机路径核验组件不可用，已停止文件操作。请重启应用，若仍失败请修复基础安装或重新构建原生引擎。'
const denied = '请使用本机固定磁盘上的常规路径。请确认文件存在且有权读取，不支持映射盘、目录联接、链接或云端占位文件。'
let hostProbe: PathProbe | undefined

// 桌面端在基础组件核验后绑定一次。缺失组件时仍可查看历史和练习，但不得降级为仅按盘符判断。
export function bindLocalProbe(probe: PathProbe | undefined) {
  if (hostProbe) throw new Error('本机路径核验组件已绑定')
  hostProbe = probe ?? (async () => { throw new Error(unavailable) })
}

// 单独的只读属性进程。路径只走有序管道，不传命令行。一个请求超时即关闭整个通道，绝不复用迟到的回复。
export function localWorker(exe: string) {
  const env: NodeJS.ProcessEnv = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR }
  const child = spawn(exe, ['--verify-local'], { cwd: dirname(exe), env, windowsHide: true, shell: false, stdio: 'pipe' })
  const waiting: Array<(accepted?: boolean) => void> = []
  let stopped = false
  function close() {
    if (stopped) return
    stopped = true
    for (const finish of waiting.splice(0)) finish()
    if (child.pid && child.exitCode === null && !child.killed) child.kill()
  }
  for (const emitter of [child, child.stdin, child.stdout, child.stderr]) emitter.on('error', close)
  child.on('close', close)
  child.stderr.resume()
  let partial = ''
  child.stdout.on('data', (part: Buffer) => {
    const lines = (partial + part.toString('latin1')).split('\n')
    partial = lines.pop()!
    if (partial.length > 2) return close()
    for (const line of lines) {
      if (!waiting.length || !/^[01]\r?$/.test(line)) return close()
      waiting.shift()!(line[0] === '1')
    }
  })
  const check: PathProbe = (path, kind) => new Promise((accept, reject) => {
    if (stopped || waiting.length >= 128) return reject(new Error(unavailable))
    const timer = setTimeout(close, 10_000)
    waiting.push(value => {
      clearTimeout(timer)
      if (value === undefined) reject(new Error(unavailable))
      else accept(value)
    })
    child.stdin.write(JSON.stringify({ path, kind }) + '\n')
  })
  return { check, close }
}

// 在规范化之前拒绝 UNC、ADS、设备路径、父段和符号服务语法。不得先 realpath 再检查。
export function filePath(value: string, symbol = false) {
  if (!value || !isAbsolute(value) || /[\u0000-\u001f\u007f;*?"<>|]/.test(value) || /^(?:\\\\|\/\/)/.test(value) ||
    value.split(/[\\/]/).some(p => /[. ]$/.test(p)) ||
    (process.platform === 'win32' && (!/^[a-z]:[\\/]/i.test(value) || value.slice(2).includes(':') ||
      value.split(/[\\/]/).some(p => /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(p))))) {
    throw new Error(symbol ? '符号目录必须为本机绝对路径，不得含星号、分号或重定向' : '请选择本机磁盘上的常规绝对路径')
  }
  return resolve(value)
}

// 启动前仅核验受信任的应用基础目录。独立测试及无宿主脚本没有桌面进程，仍逐段拒绝链接。
// 读取用户选入文件的桌面端和 analyze 命令必须在使用之前显式绑定 Windows 原生盘符核验。
export async function localTarget(path: string, kind: PathKind) {
  const target = filePath(path)
  if (hostProbe) {
    if (!await hostProbe(target, kind)) throw new Error(denied)
  } else {
    if (process.versions.electron) throw new Error(unavailable)
    let part = parse(target).root
    for (const segment of target.slice(part.length).split(sep)) {
      if (!segment) continue
      part = join(part, segment)
      const entry = await lstat(part).catch(error => {
        if (kind.endsWith('-or-new') && (error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        throw error
      })
      if (!entry) break
      const directory = part !== target || kind.startsWith('directory')
      if (entry.isSymbolicLink() || !(directory ? entry.isDirectory() : entry.isFile())) throw new Error(denied)
    }
  }
  return target
}

export async function localDirectory(path: string) {
  return localTarget(filePath(path, true), 'directory')
}

const stamp = (data: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
  [data.dev, data.ino, data.size, data.mtimeNs, data.ctimeNs].join('/')

async function readOnly(target: string) {
  try {
    return await open(target, 'r')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EACCES' || code === 'EPERM' || code === 'EBUSY') {
      throw new Error('转储缺少读取权限或被占用。请将已获授权的完整副本放在可读取的本机目录后重试。')
    }
    throw new Error('无法只读打开转储，请检查原件是否仍在所选位置。')
  }
}

export async function verifyStamp(file: FileIdentity) {
  const target = await localTarget(file.path, 'file')
  const now = await lstat(target, { bigint: true })
  if (!now.isFile() || now.isSymbolicLink()) throw new Error(denied)
  if (stamp(now) !== file.stamp) throw new Error('原文件已移动或改变，已中止调查。请重新关联原件或新建案件。')
}

export async function inspect(path: string): Promise<FileIdentity> {
  const target = await localTarget(path, 'file')
  if (extname(target).toLowerCase() !== '.dmp') throw new Error('目前仅支持 .dmp 转储')
  const handle = await readOnly(target)
  try {
    const data = await handle.stat({ bigint: true })
    if (!data.isFile()) throw new Error('不是普通文件')
    const buf = Buffer.alloc(0x38)
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0)
    const signature = buf.toString('latin1', 0, 8)
    if (signature.startsWith('MDMP')) throw new Error('这是 MDMP 格式的转储，当前不支持。请选择 PAGEDU64 格式的 Windows x64 内核转储。')
    if (signature === 'PAGEDUMP') throw new Error('这是 32 位内核转储，请选择 Windows x64 转储')
    if (bytesRead < buf.length) throw new Error('文件为空或转储头不完整，请确认文件已复制完成')
    if (signature !== 'PAGEDU64') throw new Error('文件头不属于支持的 Windows 内核转储')
    const machine = buf.readUInt32LE(0x30)
    if (machine !== 0x8664) throw new Error((machine === 0xaa64 ? '这是 ARM64 转储' : '无法确认 x64 架构') + '，目前仅支持 Windows x64 内核转储。')
    return { path: target, name: basename(target), bytes: Number(data.size), modified: Number(data.mtimeMs), stamp: stamp(data), sha256: '' }
  } finally {
    await handle.close()
  }
}

export async function hashFile(file: FileIdentity, signal: AbortSignal, progress?: (read: number) => void) {
  signal.throwIfAborted()
  const target = await localTarget(file.path, 'file')
  signal.throwIfAborted()
  const source = await readOnly(target)
  try {
    const sha = createHash('sha256')
    let bytes = 0
    if (stamp(await source.stat({ bigint: true })) !== file.stamp) throw new Error('打开前文件已被替换')
    progress?.(0)
    signal.throwIfAborted()
    const stream = source.createReadStream({ autoClose: false, signal, highWaterMark: 4 * 1024 * 1024 })
    for await (const chunk of stream) {
      signal.throwIfAborted()
      sha.update(chunk)
      bytes += chunk.length
      progress?.(bytes)
    }
    signal.throwIfAborted()
    await verifyStamp(file)
    signal.throwIfAborted()
    if (bytes !== file.bytes) throw new Error('转储读取不完整，不能确认内容身份')
    const digest = sha.digest('hex')
    if (file.sha256 && file.sha256 !== digest) throw new Error('所选文件与案件不符，已保留原记录')
    return digest
  } finally {
    await source.close()
  }
}
