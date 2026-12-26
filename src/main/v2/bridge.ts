import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname,join } from 'node:path'
import { z } from 'zod'
import { inPageCategory, type NativeFault, type NativeOp, type NativeRequest, type NativeResult } from '../../shared/v2/native'
import { type FileIdentity, verifyStamp } from './files'

type WithoutId<T> = T extends unknown ? Omit<T, 'id'> : never
export type Command = WithoutId<NativeRequest>
export type Query = Exclude<Command,{op:'open'}> & { op: Exclude<NativeOp,'open'|'close'> }

const count = z.number().int().nonnegative()
const text = z.string()
const addr = text.regex(/^0x[0-9a-f]{1,16}$/i)
const page = { total: count, offset: count, nextOffset: count.nullable() }
const moduleShape = z.looseObject({
  id: text.regex(/^m\d+$/), name: text, index: count, size: count, timestamp: count, checksum: count,
  base: addr, end: addr, loaded: z.boolean(), symbolType: text, attempted: z.boolean(),
  symbolState: z.enum(['not_attempted','deferred','no_identity','not_found','mismatch','exports','matched','unverified','error','unloaded']),
  version: text.optional(), pdbAge: count.optional(), pdbGuid: text.optional(), pdbName: text.optional(), pdbPath: text.optional()
})
const location = { ip: addr, mapping: z.enum(['unique','ambiguous','missing','partial']), moduleId: text.optional(), module: text.optional() }
const byte = count.max(255)
const readability = z.enum(['captured','unavailable','not_checked'])
const moduleId = text.regex(/^m\d+$/)
const matchState = z.enum(['match','mismatch','missing'])

function coherentInPage(f: NativeFault): boolean {
  const state = f.inPageStatus
  if (state === 'verified') {
    if (!f.ioStatus || !f.ioCategory || inPageCategory(f.ioStatus) !== f.ioCategory) return false
  } else if (f.ioStatus || f.ioCategory) return false
  // 旧版可以返回匹配的异常头，不能凭此声称已读到操作或下层状态。
  if (!state) return f.exceptionCode !== '0xc0000006' || (!f.detailed && !f.access && !f.accessAddress && !f.accessStatus)
  if (f.exceptionCode !== '0xc0000006' || f.exceptionRecord !== 'match' || f.exceptionAddress !== f.ip ||
    !f.contextIP || f.accessStatus || f.nullExecution) return false
  if (f.contextIP === 'missing') {
    if (f.savedIP) return false
  } else if (!f.savedIP || (f.contextIP === 'match') !== (f.savedIP === f.ip)) return false
  const detail = state === 'verified' || state === 'invalid_status'
  if (detail && (!f.detailed || !f.targetClass || !f.targetPage || !f.targetMapping || f.contextIP === 'mismatch')) return false
  if (!detail && (f.detailed || f.targetClass || f.targetPage || f.targetMapping || f.targetModuleId)) return false
  return detail || state === 'available' ? !!f.access && !!f.accessAddress : !f.access && !f.accessAddress
}

const layer = z.looseObject({
  index:count,current:z.boolean(),major:byte.optional(),minor:byte.optional(),device:addr.optional(),
  driver:addr.optional(),driverStart:addr.optional(),moduleId:moduleId.optional(),powerStateType:z.enum(['device','system']).optional(),
  targetState:count.min(1).max(6).optional(),shutdownType:count.max(8).optional(),
  completionRoutine:addr.optional(),completionMapping:location.mapping.optional(),
  completionModuleId:moduleId.optional(),completionControl:byte.optional()
})
const shapes: Record<NativeOp,z.ZodType> = {
  open: z.looseObject({architecture:z.literal('x64'),dumpClass:text,code:count,args:z.array(addr).length(4),build:count,loaded:count,unloaded:count,processors:count,symbolPath:text}),
  close: z.object({ closed:z.literal(true) }),
  modules: z.looseObject({...page,modules:z.array(moduleShape).max(1024),missing:z.array(count),loaded:count,unloaded:count}),
  fault: z.looseObject({...location,detailed:z.boolean().optional(),access:z.enum(['read','write','execute']).optional(),
    exceptionRecord:matchState.optional(),contextIP:matchState.optional(),savedIP:addr.optional(),
    exceptionCode:addr.optional(),exceptionAddress:addr.optional(),nullExecution:z.literal(true).optional(),
    accessStatus:z.enum(['verified','missing_parameters','unknown_operation']).optional(),
    inPageStatus:z.enum(['available','missing_parameters','unknown_operation','verified','invalid_status']).optional(),
    ioStatus:text.regex(/^0x[c-f][0-9a-f]{7}$/).optional(),
    ioCategory:z.enum(['timeout','device_error','device_missing','resources','other']).optional(),
    accessAddress:addr.optional(),targetClass:z.enum(['zero','low','kernel','other']).optional(),
    targetMapping:location.mapping.optional(),targetModuleId:moduleId.optional(),
    targetPage:readability.optional()}).refine(coherentInPage),
  stack: z.looseObject({threadId:text,frames:z.array(z.looseObject({...location,index:count,stack:addr,returnAddress:addr})).max(256),truncated:z.boolean(),contextRestored:z.boolean()}),
  threads: z.looseObject({...page,scope:z.enum(['process_list','current_only','known_only','unavailable']),threads:z.array(z.looseObject({id:text,address:addr,current:z.boolean(),state:byte.optional(),waitReason:byte.optional()})).max(512)}),
  power: z.looseObject({subtype:count,layers:z.array(layer).max(64),devices:z.array(layer).max(64),
    detailed:z.boolean().optional(),threadState:byte.optional(),threadWaitReason:byte.optional(),
    pdo:addr.optional(),irp:addr.optional(),blockedThread:addr.optional(),requestThread:addr.optional(),threadId:text.optional(),
    triageVerified:z.boolean().optional(),currentLocation:byte.optional(),stackCount:byte.optional(),
    threadObject:z.enum(['verified','unavailable','not_checked']).optional(),
    pdoCheck:z.enum(['matched','not_seen','incomplete','unknown']).optional(),
    parameterPages:z.union([
      z.strictObject({pdo:readability,irp:readability,triage:readability}),
      z.strictObject({blockedThread:readability,triage:readability})
    ]).optional()
  }).refine(({subtype,parameterPages:p})=>!p||(subtype===3&&'irp' in p)||(subtype===4&&'blockedThread' in p)),
  lookup: z.looseObject({moduleId:text,kind:z.enum(['export','type','field','symbol']),name:text}),
  reload: z.looseObject({ module:moduleShape,symbolPath:text })
}
const envelope = z.object({ id:text, op:text, ok:z.boolean(), complete:z.boolean(), elapsedMs:z.number().nonnegative(), reason:text.optional(), output:text, data:z.unknown() })
const MAX_FRAME = 8 * 1024 * 1024
export interface BridgeOptions { exe: string; args?: string[]; timeout?: number; idle?: number; scratch?:string; validate?:()=>Promise<void> }
type Frame = { id:string; op:NativeOp; faultDetail:boolean; finish:(value:NativeResult | Error)=>void }

// stdout 只接受有序的 JSONL 帧。命令被中断后永远不复用旧管道或其隐式上下文。
export class Engine {
  private readonly child: ChildProcessWithoutNullStreams
  private active?: Frame
  private fragments: Buffer[] = []
  private buffered = 0
  private stopped = false
  private lease?: NodeJS.Timeout
  readonly instance = randomUUID()
  constructor(private readonly options: BridgeOptions) {
    const env: NodeJS.ProcessEnv = {}
    for (const name of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'SystemDrive', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS']) {
      if (process.env[name]) env[name] = process.env[name]
    }
    // DbgEng 缺少 LOCALAPPDATA 会在当前工作目录创建字面量目录。所有隐式临时目录与运行时分离。
    const scratch=options.scratch??join(tmpdir(),'KernelDumpAgentV2','debugger')
    mkdirSync(scratch,{recursive:true})
    for(const key of ['LOCALAPPDATA','APPDATA','USERPROFILE','TEMP','TMP'])env[key]=scratch
    this.child = spawn(options.exe,options.args ?? ['--v2'],{
      env, cwd:dirname(options.exe), windowsHide:true, shell:false, stdio:'pipe'
    })
    this.child.stderr.resume()
    this.child.on('error',()=>this.stop('调试引擎无法启动，请检查安装完整性'))
    this.child.stdin.on('error',()=>this.stop('调试通道已关闭'))
    this.child.stdout.on('error',()=>this.stop('读取调试结果失败'))
    this.child.stdout.on('data',(part:Buffer)=>this.consume(part))
    this.child.on('close',(code)=>this.stop('调试进程已退出（'+(code??'中断')+'），下次查询将重新打开'))
  }
  get alive() { return !this.stopped }
  private consume(chunk:Buffer) {
    if (this.stopped) return
    const frame = this.active
    if (!frame) return this.stop('收到未请求的调试结果')
    const end = chunk.indexOf(10)
    this.buffered += chunk.length
    if (this.buffered > MAX_FRAME || (end >= 0 && end !== chunk.length - 1)) return this.stop('调试结果超出单次边界或出现多余帧，已丢弃并停止引擎')
    this.fragments.push(chunk)
    if (end < 0) return
    try {
      const raw = new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(this.fragments))
      this.buffered = 0
      this.fragments = []
      const result = envelope.parse(JSON.parse(raw))
      if (result.id !== frame.id || result.op !== frame.op) return this.stop('调试响应与请求不匹配')
      if (result.ok) {
        shapes[frame.op].parse(result.data)
        if (frame.op === 'fault') {
          const fault = result.data as NativeFault
          if (frame.faultDetail && fault.contextIP === 'mismatch') throw new Error('fault conflict')
          if (fault.inPageStatus || fault.exceptionCode === '0xc0000006') {
            if (!!fault.detailed !== frame.faultDetail) throw new Error('fault stage')
            const partial = fault.contextIP !== 'match' || fault.targetPage === 'unavailable' ||
              fault.exceptionRecord !== 'match' || fault.inPageStatus === 'missing_parameters' ||
              fault.inPageStatus === 'unknown_operation' || fault.inPageStatus === 'invalid_status'
            if (partial && (result.complete || !result.reason)) throw new Error('fault coverage')
          }
        }
      } else if (!result.reason) throw new Error('reason')
      frame.finish(result as NativeResult)
    } catch {
      this.stop('调试引擎返回无效或不完整的数据，已终止当前实例')
    }
  }
  async run<C extends Command>(command:C,signal:AbortSignal):Promise<NativeResult<C['op']>> {
    signal.throwIfAborted()
    if (this.active) throw new Error('同一转储仍有查询运行')
    if (this.stopped) throw new Error('调试进程需要重开')
    clearTimeout(this.lease)
    const id = randomUUID()
    return new Promise((resolve,reject)=>{
      const abort = ()=>this.stop('调查已取消，下一次查询会重开转储')
      const timer = setTimeout(()=>this.stop('调试查询超时，已终止当前实例'),this.options.timeout ?? (command.op==='open'?120_000:45_000))
      this.active = { id, op:command.op, faultDetail:command.op==='fault'&&command.detail==='operation', finish:(value)=>{
        this.active=undefined
        clearTimeout(timer)
        signal.removeEventListener('abort',abort)
        if (value instanceof Error) { reject(value); return }
        this.lease = setTimeout(()=>this.stop(),this.options.idle??240_000)
        this.lease.unref()
        resolve(value as NativeResult<C['op']>)
      }}
      signal.addEventListener('abort',abort,{once:true})
      this.child.stdin.write(JSON.stringify({...command,id})+'\n')
    })
  }
  stop(reason='目标会话已关闭') {
    if (this.stopped) return
    this.stopped=true
    clearTimeout(this.lease)
    this.active?.finish(new Error(reason))
    this.fragments=[]
    if (this.child.exitCode===null && !this.child.killed) this.child.kill()
  }
}

type Binding = { engine:Engine; path:string; stamp:string; roots:string; epoch:number }
export type LiveFile = { id:string; file:FileIdentity; epoch:number }
export class EnginePool {
  private bindings = new Map<string,Binding>()
  constructor(private readonly options:BridgeOptions) {}
  async open(target:LiveFile, roots:string[], signal:AbortSignal) {
    await verifyStamp(target.file)
    signal.throwIfAborted()
    const key = target.id
    const bound = this.bindings.get(key)
    const symbolPath = roots.join(';')
    if (bound?.engine.alive && bound.stamp===target.file.stamp && bound.path===target.file.path &&
        bound.roots===symbolPath && bound.epoch===target.epoch) return { engine:bound.engine, opened:undefined }
    this.close(key)
    await this.options.validate?.()
    signal.throwIfAborted()
    const engine = new Engine(this.options)
    this.bindings.set(key,{engine,stamp:target.file.stamp,path:target.file.path,roots:symbolPath,epoch:target.epoch})
    try {
      const opened = await engine.run({op:'open',dumpPath:target.file.path,symbolPath},signal)
      await verifyStamp(target.file)
      if (!opened.ok) engine.stop()
      return {engine,opened}
    } catch (error) { engine.stop(); throw error }
  }
  close(id?:string) {
    for (const [key,bound] of this.bindings) {
      if (id && id!==key) continue
      bound.engine.stop()
      this.bindings.delete(key)
    }
  }
}
