import { z } from 'zod'
import { actionNames, displayAddress, stopCode, symbolNames, type Action, type Activity, type Coverage, type Evidence, type Sample, type Step, type Target } from '../../shared/v2/case'
import type { NativeData, NativeModule, NativeOp, NativeResult, NativeThreads } from '../../shared/v2/native'
import { type EnginePool, type Query } from './bridge'
import { hashFile, localDirectory, verifyStamp } from './files'
import { Journal, requireSample } from './journal'
import { exceptionFamily, faultFamily, revise, subtype } from './judgment'
import { exerciseOpen, exerciseRead, exerciseWait } from './replay'

export type Progress = (state:Omit<Activity,'at'>,save?:boolean)=>void
const moduleId=z.string().regex(/^m\d{1,6}$/)
const name=z.string().regex(/^[A-Za-z_?$][A-Za-z0-9_?$@]{0,119}$/)
const sample=z.enum(['A','B','C'])
const threadId=z.string().regex(/^[a-zA-Z0-9._:-]{1,60}$/)
export const actionShape=z.discriminatedUnion('op',[
  z.strictObject({sample,op:z.literal('threads'),offset:z.number().int().nonnegative().max(65536).optional()}),
  z.strictObject({sample,op:z.literal('stack'),threadId:threadId.optional()}),
  z.strictObject({sample,op:z.literal('module'),moduleId}),
  z.strictObject({sample,op:z.literal('lookup'),kind:z.enum(['field','symbol','type','export']),moduleId,name,field:name.optional()}),
  z.strictObject({sample,op:z.enum(['power','fault','exception','wait'])})
])
export function actionKey(a:Action){
  return [a.op,a.moduleId,a.threadId,a.kind,a.name,a.field,a.offset??0].join('|')
}
export function allowed(s:Sample,action:Action,replay:boolean) {
  const a=actionShape.parse(action)
  if(s.id!==a.sample||!s.open)throw new Error('必须先打开该样本并核实目标')
  const code=s.open.value.code
  if(a.op==='power'&&![3,4].includes(subtype(s)??0))throw new Error('此电源分支与停止参数不符')
  if(a.op==='fault'&&!faultFamily(code))throw new Error('没有适用于此停止码的直接故障地址')
  if(a.op==='exception'&&!exceptionFamily(code))throw new Error('此现场不支持按 0x7E 上下文展开')
  if(a.op==='wait'&&(!replay||!s.power?.value.irp))throw new Error('此操作仅适用于附带队列记录的合成练习')
  if(a.op==='stack'&&a.threadId&&a.threadId!=='current'&&a.threadId!==s.power?.value.threadId&&!s.threads?.value.threads.some(t=>t.id===a.threadId))throw new Error('只允许使用本样本已核实的线程编号')
  if(a.op==='threads'&&a.offset&&s.threads?.value.nextOffset!==a.offset)throw new Error('只能从上一页的边界继续读取')
  if((a.op==='module'||a.op==='lookup')&&!s.modules.some(m=>m.id===a.moduleId&&(m.loaded||a.op==='module')))throw new Error('该模块不是当前样本的可用目标')
  if(a.op==='lookup'&&((a.kind==='field')!==!!a.field))throw new Error('字段查询必须提供类型和字段名称')
  return a
}
function toQuery(a:ReturnType<typeof allowed>):Query {
  switch(a.op) {
    case 'threads':return {op:'threads',offset:String(a.offset??0),limit:'64'}
    case 'stack':return {op:'stack',threadId:a.threadId??'current',limit:'64'}
    case 'module':return {op:'modules',moduleId:a.moduleId}
    case 'lookup':return {op:'lookup',kind:a.kind,name:a.name,field:a.field,moduleId:a.moduleId}
    case 'exception':return {op:'stack',threadId:'exception',limit:'64'}
    case 'power':return {op:'power'}
    case 'fault':return {op:'fault'}
    case 'wait':throw new Error('没有与此回放对应的原生命令')
  }
}
export function errorText(e:unknown) {
  if(e instanceof z.ZodError)return '请求的参数格式不符合约束'
  if(e instanceof DOMException&&e.name==='AbortError')return '已取消'
  return e instanceof Error?e.message.slice(0,480):'未能完成此操作'
}
function outline<R extends NativeOp>(reply:NativeResult<R>) {
  if(!reply.ok)return reply.reason
  const d=reply.data
  switch(reply.op){
    case 'open':{const o=d as NativeData['open'];return [stopCode(o.code),o.dumpClass,'Build '+o.build,'已加载 '+o.loaded+' 个模块'].join(' · ')}
    case 'modules':{const o=d as NativeData['modules'];return o.modules.length===1?o.modules[0]!.name+' · '+symbolNames[o.modules[0]!.symbolState]:'本页 '+o.modules.length+' 个模块 · 总计 '+o.total+(o.missing.length?' · '+o.missing.length+' 个无法读取':'')}
    case 'power':{const o=d as NativeData['power'];return o.subtype===3?
      'IRP '+displayAddress(o.irp)+' · '+o.layers.length+' 个请求栈位置 · '+o.devices.length+' 个设备':'持锁线程 '+displayAddress(o.blockedThread)}
    case 'fault':{const o=d as NativeData['fault'];return displayAddress(o.ip)+' · '+(o.mapping==='unique'&&o.module?o.module:'未唯一映射')+(o.contextIP==='mismatch'||o.exceptionRecord==='mismatch'?' · 现场冲突':'')}
    case 'stack':{const o=d as NativeData['stack'];return o.threadId+' · '+o.frames.length+' 帧'+(o.truncated?' · 栈已截断':'')}
    case 'threads':{const o=d as NativeData['threads'];return (o.scope==='current_only'?'仅当前线程':o.scope==='unavailable'?'线程列表不可用':'本页 '+o.threads.length+' 条线程记录')+(o.nextOffset!==null?' · 存在后续页':'')}
    case 'lookup':{const o=d as NativeData['lookup'];return o.name+(o.field?'.'+o.field:'')+(o.address?' · '+displayAddress(o.address):'')+(o.offset!==undefined?' · 偏移 '+o.offset:'')+(o.size!==undefined?' · 长度 '+o.size:'')}
    case 'reload':{const m=(d as NativeData['reload']).module;return m.name+' · '+symbolNames[m.symbolState]+(m.reason?' · '+m.reason:'')}
    default:return reply.reason??'已完成'
  }
}
function putModules(s:Sample,items:NativeModule[],ref:string) {
  const list=new Map(s.modules.map(m=>[m.id,m]))
  for(const m of items) {
    const old=list.get(m.id)
    if(old&&(m.base!==old.base||m.size!==old.size||m.name.toLowerCase()!==old.name.toLowerCase()))throw new Error('模块编号对应的映像发生变化，无法沿用原有归属')
    list.set(m.id,m)
    s.moduleRefs[m.id]=ref
  }
  s.modules=[...list.values()].sort((a,b)=>a.index-b.index)
}
class ThreadBindingError extends Error {}
const specialStack=(id?:string)=>!id||id==='current'||id==='exception'
const generation=(s:Sample)=>s.threadGeneration?'g'+s.threadGeneration+':':''
function qualify(s:Sample,id:string) {
  if(!/^t\d{1,12}$/.test(id))throw new ThreadBindingError('调试器返回了无效线程编号')
  return generation(s)+id
}
function addressKey(address?:string) {
  if(!address||!/^0x[0-9a-f]{1,16}$/i.test(address))return
  const value=BigInt(address)
  return value?value.toString(16):undefined
}
function powerAddress(p?:NativeData['power']) {
  return addressKey(p?.subtype===4?p.blockedThread:p?.requestThread)
}

// 保留原件、原始证据和历史判断。仅撤销旧实例签发的临时线程编号以及依赖这些编号的分页、栈和动作。
function detachThreads(s:Sample) {
  s.threadGeneration=(s.threadGeneration??0)+1
  delete s.threads;delete s.threadRefs;delete s.threadInstance
  s.stacks=s.stacks.filter(st=>specialStack(st.value.threadId))
  if(s.power?.value.threadId) {
    const {threadId:_,...value}=s.power.value
    s.power={ref:s.power.ref,value}
    delete s.actions[actionKey({sample:s.id,op:'power'})]
  }
  if(s.waits?.value.thread) {
    const {thread:_,...value}=s.waits.value
    s.waits={ref:s.waits.ref,value}
  }
  for(const key of Object.keys(s.actions)) {
    const [op,,id]=key.split('|')
    if(op==='threads'||op==='stack'&&!specialStack(id))delete s.actions[key]
  }
}

function bindThreadQuery(s:Sample,query:Query,instance:string):Query {
  if(query.op==='threads'&&Number(query.offset)>0&&
    (s.threadInstance!==instance||s.threads?.value.nextOffset!==Number(query.offset))) {
    throw new ThreadBindingError('调试会话或分页边界已变更，请从第一页重新枚举线程')
  }
  if(query.op!=='stack'||!query.threadId||specialStack(query.threadId))return query
  const id=query.threadId
  const known=s.threads?.value.threads.some(t=>t.id===id)||s.power?.value.threadId===id
  const prefix=generation(s)
  if(!known||instance!==s.threadInstance||!id.startsWith(prefix)||!/^t\d{1,12}$/.test(id.slice(prefix.length))) {
    throw new ThreadBindingError('调试进程已重开，请重新枚举线程并核对对象地址')
  }
  return {...query,threadId:id.slice(prefix.length)}
}

function putThreads(s:Sample,o:NativeThreads,item:Evidence,query?:Query) {
  const previous=o.offset?s.threads?.value:undefined
  const rows=o.threads.map(t=>({...t,id:qualify(s,t.id)}))
  const end=o.offset+rows.length
  if(query?.op!=='threads'||Number(query.offset??0)!==o.offset||end>o.total||
    (o.nextOffset===null?end!==o.total:end!==o.nextOffset||end<=o.offset||end>=o.total)||
    (o.offset&&(!previous||s.threadInstance!==item.instance||previous.nextOffset!==o.offset||
      previous.threads.length!==o.offset||previous.total!==o.total||previous.scope!==o.scope))) {
    throw new ThreadBindingError('线程分页边界不一致，拒绝合并本页')
  }
  const threads=[...(previous?.threads??[]),...rows]
  const identities=new Map(threads.map(t=>[addressKey(t.address),t.id]))
  if(identities.has(undefined)||identities.size!==threads.length||new Set(threads.map(t=>t.id)).size!==threads.length) {
    throw new ThreadBindingError('线程编号或对象地址重复、缺失，拒绝合并本页')
  }
  const p=s.power?.value
  const address=powerAddress(p)
  const rebound=address?identities.get(address):undefined
  if(p?.threadId&&(rebound&&rebound!==p.threadId||threads.some(t=>t.id===p.threadId&&addressKey(t.address)!==address))) {
    throw new ThreadBindingError('线程编号与请求引用的对象地址冲突，拒绝合并本页')
  }
  // 完成全部一致性检查后再更新当前视图，错误响应只进入证据历史。
  if(!o.offset) {
    s.threadRefs={}
    for(const key of Object.keys(s.actions))if(key.startsWith('threads|'))delete s.actions[key]
  }
  for(const t of rows)(s.threadRefs??={})[t.id]=item.id
  s.threadInstance=item.instance
  s.threads={ref:item.id,value:{...o,offset:0,threads}}
  if(s.power&&p&&rebound&&!p.threadId)s.power={ref:s.power.ref,value:{...p,threadId:rebound}}
}
function assign(s:Sample,d:NativeResult,item:Evidence,command?:Query) {
  if(!d.ok)return
  const ref=item.id
  switch(d.op){
    case 'open':s.open={ref,value:d.data as NativeData['open']};break
    case 'modules':putModules(s,(d.data as NativeData['modules']).modules,ref);break
    case 'power':{
      const value={...d.data as NativeData['power']}
      if(value.threadId) {
        const address=powerAddress(value)
        const id=qualify(s,value.threadId)
        if(!address||value.subtype!==subtype(s)||(value.subtype===4&&address!==addressKey(s.open?.value.args[2]))||
          s.threads?.value.threads.some(t=>(id===t.id)!==(addressKey(t.address)===address))) {
          throw new ThreadBindingError('电源请求的线程编号与对象地址不一致')
        }
        value.threadId=id
        s.threadInstance=item.instance
      }
      s.power={ref,value}
      break
    }
    case 'fault':s.fault={ref,value:d.data as NativeData['fault']};break
    case 'stack':{
      const value={...d.data as NativeData['stack']}
      const expected=command?.op==='stack'?command.threadId??'current':undefined
      // 回放可能将已验证的当前线程 t0 作为 current 返回。保留原文，按所选编号附加到独立槽位。
      if(item.source==='replay'&&value.threadId==='current'&&expected&&
        s.threads?.value.threads.some(t=>t.current&&t.id===expected))value.threadId=expected
      if(value.threadId!==expected) {
        throw new ThreadBindingError('调试器返回了其他线程的栈，未采纳')
      }
      if(!specialStack(value.threadId))value.threadId=qualify(s,value.threadId)
      s.stacks=s.stacks.filter(st=>st.value.threadId!==value.threadId)
      s.stacks.push({value,ref})
      break
    }
    case 'threads':putThreads(s,d.data as NativeThreads,item,command);break
    case 'lookup':s.lookups.push({ref,value:d.data as NativeData['lookup']});break
    case 'reload':putModules(s,[(d.data as NativeData['reload']).module],ref);break
  }
}
const rowToStep=(e:Evidence,cache:boolean,action:Action,purpose:string):Step=>({
  sample:e.target,title:e.title,purpose,outcome:e.detail,source:cache?'existing':e.source==='replay'?'replay':'new',refs:[e.id],ms:cache?0:e.elapsedMs,action
})

export interface CollectorConfig {
  pool?:EnginePool
  progress?:Progress
  latency?:number
}
export class Collector {
  constructor(readonly journal:Journal,private options:CollectorConfig={}) {}
  get file(){return this.journal.file}
  private progress(target:Target,label:string,done?:number,total?:number,save=false) {
    if(save)this.journal.save()
    this.options.progress?.({target,label,done,total},save)
  }
  private record(s:Sample, op:string, title:string, result:NativeResult, instance:string, purpose?:string, replaces?:string, command?:Query) {
    const completeness:Coverage=!result.ok?'failed':!result.complete?'partial':'complete'
    const detail=outline(result)
    const item=this.journal.add(s.id,{
      op,title,instance,purpose,replaces,coverage:completeness,source:this.file.replay?'replay':'dbgeng',
      detail:detail+(result.reason&&result.reason!==detail?' · '+result.reason:''),elapsedMs:result.elapsedMs
    },{command:command??{op:'open'},response:result})
    try {
      assign(s,result,item,command)
    }catch(error){
      if(!(error instanceof ThreadBindingError))throw error
      // 原始响应已由 Journal 保留。不能把拒绝合并的一次查询记为一条成功加一条失败。
      item.coverage='failed'
      item.detail=error.message
      delete item.replaces
    }
    return item
  }
  private async connect(s:Sample,signal:AbortSignal,initial=false) {
    if(this.file.replay) {
      if(!s.open||initial){
        this.record(s,'open','识别停止参数',{id:'practice',op:'open',ok:true,complete:true,output:'合成事件',elapsedMs:0,data:exerciseOpen(s.id)},'practice')
      }
      return
    }
    const {pool}=this.options
    if(!pool)throw new Error('未安装本机调试引擎，仍可查看历史调查')
    const paths=await Promise.all([...s.roots,...(s.publicSymbols?s.publicRoots??[]:[])].map(localDirectory))
    const {engine,opened}=await pool.open(s,paths,signal)
    if(opened) {
      const original=s.open
      const before=original?.value
      if(opened.ok&&before&&(opened.data.code!==before.code||opened.data.args.join()!==before.args.join()||before.build!==opened.data.build)) {
        pool.close(s.id)
        throw new Error('重开后的现场身份冲突，已终止本次调查')
      }
      const entry=this.record(s,initial?'open':'reopen',initial?'识别停止参数':'恢复调试会话',opened,engine.instance)
      if(!opened.ok)throw new Error(entry.detail)
      if(!initial&&original) {
        s.open=original
        detachThreads(s)
      }
    }
    return engine
  }
  private async read(s:Sample,command:Query,op:string,title:string,signal:AbortSignal,purpose?:string,replaces?:string) {
    signal.throwIfAborted()
    let instance=''
    const start=Date.now()
    try {
      const engine=await this.connect(s,signal)
      instance=engine?.instance??'practice'
      command=bindThreadQuery(s,command,instance)
      const result=engine?await engine.run(command,signal):await exerciseRead(s,command,signal,this.options.latency)
      if(engine)await verifyStamp(s.file)
      const item=this.record(s,op,title,result,instance,purpose,replaces,command)
      if(result.op==='stack'&&result.ok&&!(result.data as NativeData['stack']).contextRestored)this.options.pool?.close(s.id)
      return {item,result:item.coverage==='failed'&&result.ok?undefined:result}
    } catch(error) {
      const item=this.journal.add(s.id,{op,title,purpose,replaces:error instanceof ThreadBindingError?undefined:replaces,instance,source:this.file.replay?'replay':'dbgeng',
        detail:errorText(error),coverage:signal.aborted?'cancelled':'failed',elapsedMs:Date.now()-start},{command,error:errorText(error)})
      if(signal.aborted)throw error
      return {item,result:undefined}
    }
  }
  async run(action:Action,purpose:string,signal:AbortSignal,force=false):Promise<Step> {
    signal.throwIfAborted()
    const s=requireSample(this.file,action.sample)
    const a=allowed(s,action,!!this.file.replay)
    const key=actionKey(a)
    const prior=this.file.evidence.find(e=>e.id===s.actions[key])
    if(!force&&prior)return rowToStep(prior,true,a,purpose)
    const title=actionNames[a.op]
    this.progress(s.id,title)
    let entry:Evidence
    if(a.op==='wait'&&this.file.replay) {
      const value=exerciseWait(s.id,this.file.replay)
      entry=this.journal.add(s.id,{op:a.op,title,detail:value.basis,source:'replay',coverage:value.state==='unknown'?(s.id==='A'?'absent':'partial'):'complete',purpose,replaces:prior?.id},value)
      s.waits={value,ref:entry.id}
    }else {
      const command=toQuery(a)
      const {item}=await this.read(s,command,a.op,title,signal,purpose,prior?.id)
      entry=item
    }
    // 跨实例拒绝的动作不占用新实例的去重键。失败页可沿已验证的边界再次读取。
    const staleStack=a.op==='stack'&&a.threadId&&!specialStack(a.threadId)&&!a.threadId.startsWith(generation(s))
    if(staleStack||a.op==='threads'&&entry.coverage==='failed')delete s.actions[key]
    else s.actions[key]=entry.id
    return rowToStep(entry,false,a,purpose)
  }
  private async modules(s:Sample,signal:AbortSignal) {
    let offset=0
    s.moduleCoverage='complete'
    for(let page=0;page<256;page++) {
      this.progress(s.id,'核实模块范围与符号状态',offset,s.moduleCount)
      const {result}=await this.read(s,{op:'modules',offset:String(offset),limit:'256'},'modules','枚举模块 · 第 '+(page+1)+' 页',signal)
      if(!result?.ok){s.moduleCoverage=s.modules.length?'partial':'failed';return}
      const batch=result.data as NativeData['modules']
      if(batch.offset!==offset||s.moduleCount!==undefined&&batch.total!==s.moduleCount||batch.missing.length||!result.complete)s.moduleCoverage='partial'
      s.moduleCount=batch.total
      if(batch.nextOffset===null){if(s.modules.length!==batch.total)s.moduleCoverage='partial';return}
      if(batch.nextOffset<=offset||batch.nextOffset>batch.total){s.moduleCoverage='partial';return}
      offset=batch.nextOffset
    }
    s.moduleCoverage='partial'
  }
  private async identify(s:Sample,signal:AbortSignal) {
    if(this.file.replay||s.file.sha256&&s.actions.hash)return
    let tick=0
    const t=Date.now()
    s.file.sha256=await hashFile(s.file,signal,read=>{
      if(Date.now()-tick>160||read===s.file.bytes){
        tick=Date.now()
        this.progress(s.id,'核对文件指纹',read,s.file.bytes)
      }
    })
    const e=this.journal.add(s.id,{title:'核实原件身份',op:'hash',detail:'SHA-256 · '+s.file.sha256,coverage:'complete',source:'file',
      elapsedMs:Date.now()-t},{sha256:s.file.sha256,bytes:s.file.bytes})
    s.actions.hash=e.id
  }
  async initial(samples:Sample[],signal:AbortSignal) {
    for(const s of samples) {
      signal.throwIfAborted()
      s.status='opening'
      delete s.error
      this.progress(s.id,'打开转储')
      const start=this.file.evidence.length
      try {
        await this.connect(s,signal,true)
        if(!s.open)throw new Error('未获得停止参数')
        this.progress(s.id,'已读取停止参数')
        const code=s.open.value.code
        if(faultFamily(code))await this.run({sample:s.id,op:'fault'},'将参数地址与异常记录及保存的上下文交叉核对',signal)
        if([3,4].includes(subtype(s)??0))await this.run({sample:s.id,op:'power'},'根据电源子型定位请求或持锁线程',signal)
        await this.modules(s,signal)
        this.progress(s.id,'已读取第一批证据')
        await this.run({sample:s.id,op:'stack'},'保留当前线程与停止路径',signal)
        if(exceptionFamily(code))await this.run({sample:s.id,op:'exception'},'比较异常上下文与当前线程的调用路径',signal)
        if(s.power?.value.threadId)await this.run({sample:s.id,op:'stack',threadId:s.power.value.threadId},'定位持锁线程的等待路径',signal)
        if(this.file.replay&&s.id==='A')await this.run({sample:s.id,op:'wait'},'探测小型快照的队列覆盖',signal)
        s.status=s.moduleCoverage==='complete'&&!this.file.evidence.slice(start).some(e=>e.coverage!=='complete')?'ready':'partial'
      }catch(error) {
        s.status=signal.aborted?'cancelled':'failed'
        s.error=errorText(error)
        if(!this.file.evidence.slice(start).some(e=>e.coverage==='failed'))this.journal.add(s.id,{op:'open',title:'调试引擎未能完成初查',
          detail:s.error,source:this.file.replay?'replay':'dbgeng',coverage:signal.aborted?'cancelled':'failed'},s.error)
        this.options.pool?.close(s.id)
      }
      this.progress(s.id,'保存初查证据',undefined,undefined,true)
    }
    revise(this.file,'基础调查')
    this.progress(samples[0]!.id,'初查完成',undefined,undefined,true)
    for(const s of samples) {
      if(!s.open)continue
      try {
        await this.identify(s,signal)
      } catch(error){
        s.status=signal.aborted?'cancelled':'partial'
        s.error=errorText(error)
        this.options.pool?.close(s.id)
        this.journal.add(s.id,{op:'hash',title:'未完成文件核验',detail:s.error,coverage:signal.aborted?'cancelled':'failed',source:'file'},s.error)
      }
    }
    revise(this.file,'文件身份核验')
    this.journal.save()
    signal.throwIfAborted()
  }

  async retry(s:Sample,signal:AbortSignal) {
    if(this.file.replay)throw new Error('可重新创建练习查看初始状态')
    if(s.file.sha256)await hashFile(s.file,signal)
    this.clear(s)
    await this.initial([s],signal)
  }
  private clear(s:Sample) {
    this.options.pool?.close(s.id)
    s.epoch++
    s.threadGeneration=(s.threadGeneration??0)+1
    s.actions=s.actions.hash?{hash:s.actions.hash}:{}
    s.modules=[];s.moduleRefs={};s.stacks=[];s.lookups=[]
    delete s.power;delete s.fault;delete s.threads;delete s.threadRefs;delete s.threadInstance
    delete s.moduleCount;delete s.moduleCoverage;delete s.open
  }
  async resymbol(s:Sample,ids:string[],signal:AbortSignal,reason:string) {
    if(this.file.replay)throw new Error('合成快照没有可重新加载的 PDB')
    if(!s.open)throw new Error('请先恢复该样本')
    const old=new Map(s.modules.map(m=>[m.id,m]))
    const lookup=s.lookups
    const previousThread=s.threads
    const previousWaits=s.waits
    const refs=s.moduleRefs
    const changes:string[]=[]
    const selection=[...new Set(ids)]
    const earlier=s.open.value.code
    if(selection.some(id=>!old.get(id)?.loaded))throw new Error('只能重新加载已核实且处于加载状态的模块')
    this.clear(s)
    delete s.waits
    s.status='opening'
    delete s.error
    const start=this.file.evidence.length
    try {
      await this.connect(s,signal,true)
      if(!s.open||s.open.value.code!==earlier)throw new Error('无法恢复同一转储')
      // DbgEng 会话会缓存已经解析的模块和上下文。变更路径后新建进程，防止旧 PDB 污染新证据。
      await this.modules(s,signal)
      for(const [i,id] of selection.entries()){
        const before=old.get(id)!
        const m=s.modules.find(m=>m.id===id)
        if(!m||before.name!==m.name||before.base!==m.base) throw new Error('模块范围发生变化，停止本次重载')
        this.progress(s.id,'加载 '+m.name,i,selection.length)
        const {item}=await this.read(s,{op:'reload',moduleId:id},'reload','重载 '+m.name,signal,reason,refs[id])
        const after=s.modules.find(mod=>mod.id===id)
        const label=after?symbolNames[after.symbolState]:'未知'
        s.symbols.push({at:item.at,moduleId:id,ref:item.id,before,after,status:label,detail:item.detail})
        changes.push(s.id+' · '+m.name+' · '+symbolNames[before.symbolState]+' → '+label)
      }
      const recheck=(action:Action)=>this.run(action,'符号环境变化后复核现场',signal,true)
      if(faultFamily(earlier))await recheck({sample:s.id,op:'fault'})
      if([3,4].includes(subtype(s)??0))await recheck({sample:s.id,op:'power'})
      await recheck({sample:s.id,op:'stack'})
      if(exceptionFamily(earlier))await recheck({sample:s.id,op:'exception'})
      if(s.power?.value.threadId)await recheck({sample:s.id,op:'stack',threadId:s.power.value.threadId})
      if(previousThread)await recheck({sample:s.id,op:'threads'})
      const keys=new Set<string>()
      for(const entry of lookup.slice(-16).reverse()){
        const {moduleId,kind,name,field}=entry.value
        const action:Action={sample:s.id,op:'lookup',moduleId,kind,name,field}
        const key=actionKey(action)
        if(!keys.has(key)&&s.modules.some(m=>m.id===moduleId&&m.loaded))await recheck(action)
        keys.add(key)
      }
      if(previousWaits&&previousWaits.value.origin==='manual')s.waits=previousWaits
      s.status=s.moduleCoverage==='complete'&&!this.file.evidence.slice(start).some(e=>e.coverage!=='complete')?'ready':'partial'
    } catch(error) {
      s.status=signal.aborted?'cancelled':'failed'
      s.error=errorText(error)
      this.options.pool?.close(s.id)
      throw error
    } finally {
      revise(this.file,reason,[...changes,'仅采用新一代的调试记录。历史查询原文仍可追溯。'])
      this.journal.save()
    }
  }
}
