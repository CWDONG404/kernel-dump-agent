import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import { basename, extname, resolve } from 'node:path'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'
import { NativeEventSchema, type DumpMetadata, type NativeEvent } from '../shared/contracts'

export interface NativeRunResult {
  dumpClass: string
  architecture: string
}

export class NativeRunner {
  constructor(private readonly executable: string) {}

  private readonly active = new Map<string, ChildProcessWithoutNullStreams>()

  async inspectDump(path: string): Promise<DumpMetadata> {
    if (process.platform === 'win32' && (!/^[a-z]:[\\/]/i.test(path) || /[:\0]/.test(path.slice(2)))) {
      throw new Error('请选择本机磁盘上的转储文件，不支持 UNC 和设备路径。')
    }
    if (extname(path).toLowerCase() !== '.dmp') throw new Error('请选择 .dmp 文件')
    const fileStat = await stat(path)
    if (!fileStat.isFile()) throw new Error('所选路径不是普通文件')
    if (fileStat.size < 4) throw new Error('Dump 文件为空或已损坏')

    const handle = await open(path, 'r')
    try {
      const sampleSize = Math.min(65_536, fileStat.size)
      const head = Buffer.alloc(sampleSize)
      const tail = Buffer.alloc(sampleSize)
      await handle.read(head, 0, sampleSize, 0)
      await handle.read(tail, 0, sampleSize, Math.max(0, fileStat.size - sampleSize))
      const signature = head.subarray(0, 4).toString('latin1')
      if (signature==='PAGE' && head.subarray(4,8).toString('latin1')==='DUMP') {
        throw new Error('这份文件采用 32 位内核转储格式。当前版本只支持 Windows x64 内核转储。')
      }
      if (!['PAGE', 'MDMP', 'DUMP'].includes(signature)) {
        throw new Error('文件头不符合 Windows 转储格式，请确认文件完整。')
      }
      const fingerprint = createHash('sha256')
        .update(String(fileStat.size))
        .update(fileStat.mtime.toISOString())
        .update(head)
        .update(tail)
        .digest('hex')
      return {
        path: resolve(path),
        fileName: basename(path),
        size: fileStat.size,
        lastModified: fileStat.mtime.toISOString(),
        fingerprint,
        architecture: '未验证',
        dumpClass: signature==='MDMP' ? 'MDMP（待验证）' : '待 DbgEng 验证'
      }
    } finally {
      await handle.close()
    }
  }

  async run(
    sessionId: string,
    dump: DumpMetadata,
    symbolCache: string,
    onEvent: (event: NativeEvent) => Promise<void> | void,
    symbolServerEnabled = false
  ): Promise<NativeRunResult> {
    const executable = this.executable
    if (!existsSync(executable)) throw new Error('找不到本地分析引擎，请完成原生构建或重新安装应用。')
    const env = { ...process.env }
    for (const key of Object.keys(env)) {
      if (/^(?:_NT_.*PATH|_NT_SYMBOL_PROXY|DBGHELP_HOMEDIR|.*(?:TOKEN|API_KEY|SECRET|PASSWORD))$/i.test(key)) delete env[key]
    }

    const child = spawn(executable, [], {
      windowsHide: true,
      env,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe']
    })
    this.active.set(sessionId, child)
    child.stderr.resume()
    child.stdin.on('error', () => { /* 提前退出时以下方错误码为准。 */ })

    let receivedMetadata = false
    let dumpClass = dump.dumpClass
    let architecture = dump.architecture
    let fatalMessage: string | undefined
    let callbackError: Error | undefined
    let eventChain = Promise.resolve()
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    const linesFinished = new Promise<void>((accept) => lines.once('close', () => accept()))
    const enqueue = (event: NativeEvent): void => {
      eventChain = eventChain
        .then(() => onEvent(event))
        .then(() => undefined)
        .catch((error: unknown) => {
          callbackError ??= error instanceof Error ? error : new Error(String(error))
        })
    }
    lines.on('line', (line) => {
      if (!line.trim()) return
      try {
        const event = NativeEventSchema.parse(JSON.parse(line))
        if (event.type === 'metadata') {
          receivedMetadata = true
          dumpClass = event.dumpClass ?? dumpClass
          architecture = event.architecture ?? architecture
        }
        if (event.type === 'fatal') fatalMessage = event.message ?? '原生分析引擎失败'
        enqueue(event)
      } catch {
        enqueue({ type: 'warning', phase: 'engine', message: '原生引擎返回了无法解析的事件。' })
      }
    })

    const request = {
      type: 'analyze.start',
      requestId: randomUUID(),
      sessionId,
      dumpPath: dump.path,
      symbolCache,
      symbolServer: symbolServerEnabled ? 'https://msdl.microsoft.com/download/symbols' : ''
    }
    child.stdin.end(`${JSON.stringify(request)}\n`, 'utf8')

    let exitCode: number | null
    try {
      exitCode = await new Promise<number | null>((accept, reject) => {
        const timeout = setTimeout(() => {
          child.kill()
          reject(new Error('DbgEng 本地分析超过 15 分钟，已终止'))
        }, 15 * 60 * 1_000)
        child.once('error', (error) => {
          clearTimeout(timeout)
          reject(error)
        })
        child.once('exit', (code) => {
          clearTimeout(timeout)
          accept(code)
        })
      })
      await linesFinished
      await eventChain
    } finally {
      lines.close()
      this.active.delete(sessionId)
    }

    if (fatalMessage && dump.dumpClass.startsWith('MDMP') && !receivedMetadata) {
      throw new Error('这份 MDMP 未被识别为 x64 内核转储。Windows 应用崩溃时生成的转储不能用于诊断蓝屏。')
    }
    if (fatalMessage) throw new Error(fatalMessage)
    if (callbackError) throw callbackError
    if (exitCode !== 0) throw new Error('原生分析意外退出，请检查文件完整性。')
    if (!receivedMetadata || architecture !== 'x64' || !dumpClass.startsWith('kernel')) {
      throw new Error('引擎没有确认这是 x64 内核转储，已停止分析。')
    }
    return { dumpClass, architecture }
  }

  cancel(sessionId: string): void {
    this.active.get(sessionId)?.kill()
  }

}
