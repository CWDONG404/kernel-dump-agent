import { z } from 'zod'
import { actionNames, displayAddress, stopCode, symbolNames, type Action, type Activity, type Coverage, type Evidence, type Sample, type Step, type Target } from '../../shared/v2/case'
import type { NativeData, NativeModule, NativeOp, NativeResult, NativeThreads } from '../../shared/v2/native'
import { type Engine, type EnginePool, type Query } from './bridge'
import { filePath, hashFile, localDirectory, verifyStamp } from './files'
import { Journal, requireSample } from './journal'
import { contextFamily, faultFamily, revise, subtype } from './judgment'
import { exerciseOpen, exerciseRead, exerciseWait } from './replay'
import { lookupWindow, reloadDependencies } from './reload-dependencies'
import { bindHandoff, requestSites } from '../../shared/v2/handoff'
import { pageFailure } from '../../shared/v2/inpage'
import { accessStatus, actionKey, canFaultDetails, isInPage, canPowerDetails, mappedModule, nullExecution, pdoCheck,
  powerThreadVerified, targetLabel, threadLabel } from '../../shared/v2/operation'

export type Progress = (state:Omit<Activity,'at'>,save?:boolean)=>void
const moduleId=z.string().regex(/^m\d{1,6}$/)
const name=z.string().regex(/^[A-Za-z_?$][A-Za-z0-9_?$@]{0,119}$/)
const member=z.string().max(120).regex(/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/)
const sample=z.enum(['A','B','C'])
const threadId=z.string().regex(/^[a-zA-Z0-9._:-]{1,60}$/)
export const actionShape=z.discriminatedUnion('op',[
  z.strictObject({sample,op:z.literal('threads'),offset:z.number().int().nonnegative().max(65536).optional()}),
  z.strictObject({sample,op:z.literal('stack'),threadId:threadId.optional()}),
  z.strictObject({sample,op:z.literal('module'),moduleId}),
  z.strictObject({sample,op:z.literal('lookup'),kind:z.enum(['field','symbol','type','export']),moduleId,name,field:member.optional()}),
  z.strictObject({sample,op:z.enum(['power','fault','powerDetails','faultDetails','exception','wait'])})
])
export { actionKey }
export function allowed(s:Sample,action:Action,replay:boolean) {
  const a=actionShape.parse(action)
  if(s.id!==a.sample||!s.open)throw new Error('必须先打开该样本并核实目标')
  if(s.symbolSnapshot)throw new Error(s.symbolSnapshot.reason)
  const code=s.open.value.code
  if(a.op==='power'&&![3,4].includes(subtype(s)??0))throw new Error('此电源分支与停止参数不符')
  if(a.op==='fault'&&!faultFamily(code))throw new Error('没有适用于此停止码的直接故障地址')
  if(a.op==='powerDetails'&&(replay||!canPowerDetails(s)))throw new Error('需要已匹配内核符号及可核验的 0x9F 请求或持锁线程')
  if(a.op==='faultDetails'&&(replay||!canFaultDetails(s)))throw new Error('需要可核验的 0x7E 访问违规或页面调入失败记录，且保存的上下文未发生冲突')
  if(a.op==='exception'&&!contextFamily(code))throw new Error('此现场不支持按保存的异常上下文展开')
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
    case 'powerDetails':return {op:'power',detail:'operation'}
    case 'faultDetails':return {op:'fault',detail:'operation'}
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
    case 'power':{
      const o=d as NativeData['power'],layer=o.layers.find(l=>l.current)
      const label=layer&&targetLabel(layer),state=threadLabel(o.threadState,o.threadWaitReason)
      const chain=o.pdoCheck&&({matched:'PDO 链可见活动设备',not_seen:'PDO 链末端前未见活动设备',
        incomplete:'PDO 链未能完整遍历',unknown:'未核实 PDO 关联'} as const)[o.pdoCheck]
      return [o.subtype===3?'IRP '+displayAddress(o.irp)+' · '+o.layers.length+' 个请求栈位置 · '+o.devices.length+' 条设备记录':
        (o.threadObject==='verified'?'已核验持锁线程 ':'第 3 参数 ')+displayAddress(o.blockedThread),chain,
        label&&'请求目标 '+label,layer?.completionModuleId&&'完成回调映射 '+layer.completionModuleId,state].filter(Boolean).join(' · ')
    }
    case 'fault':{
      const o=d as NativeData['fault']
      return displayAddress(o.ip)+' · '+(o.mapping==='unique'&&o.module?o.module:'未唯一映射')+
        (o.nullExecution?' · 零地址执行':(o.accessStatus??o.inPageStatus)==='missing_parameters'?' · 访问参数不足':
          (o.accessStatus??o.inPageStatus)==='unknown_operation'?' · 操作类型未知':'')+
        (o.inPageStatus==='verified'?' · 下层 I/O '+o.ioStatus:o.inPageStatus==='invalid_status'?' · 下层状态无效':o.inPageStatus==='available'?' · 待查下层状态':'')+
        (o.contextIP==='mismatch'||o.exceptionRecord==='mismatch'?' · 现场冲突':'')+
        (o.detailed?' · 访问目标 '+displayAddress(o.accessAddress)+' · '+(o.targetModuleId??'没有唯一模块映射')+
          (o.targetPage==='captured'?' · 目标处一字节可读':o.targetPage==='unavailable'?' · 目标字节不可读':' · 未读目标字节'):'')
    }
    case 'stack':{const o=d as NativeData['stack'];return o.threadId+' · '+o.frames.length+' 帧'+(o.truncated?' · 栈已截断':'')}
    case 'threads':{const o=d as NativeData['threads'];return (o.scope==='current_only'?'仅当前线程':o.scope==='unavailable'?'线程列表不可用':'本页 '+o.threads.length+' 条线程记录')+(o.nextOffset!==null?' · 存在后续页':'')}
    case 'lookup':{const o=d as NativeData['lookup'];return o.name+(o.field?'.'+o.field:'')+(o.address?' · '+displayAddress(o.address):'')+(o.offset!==undefined?' · 偏移 '+o.offset:'')+(o.size!==undefined?' · 长度 '+o.size:'')}
    case 'reload':{const m=(d as NativeData['reload']).module;return m.name+' · '+symbolNames[m.symbolState]+(m.reason?' · '+m.reason:'')}
    default:return reply.reason??'已完成'
  }
}
class ModuleBindingError extends Error {}
function sameImage(a:NativeModule,b:NativeModule) {
  return a.id===b.id&&a.index===b.index&&a.loaded===b.loaded&&a.name.toLowerCase()===b.name.toLowerCase()&&
    a.base===b.base&&a.size===b.size&&a.timestamp===b.timestamp&&a.checksum===b.checksum
}

// 检查实际索引集合，显式缺失可留作部分证据。伪造下一页边界、重复条目或静默漏项均不可合入。
function checkModulePage(s:Sample,batch:NativeData['modules'],replay:boolean,query?:Query) {
  const original=s.open?.value
  if(query?.op!=='modules'||!original||batch.loaded!==original.loaded||batch.unloaded!==original.unloaded)
    throw new ModuleBindingError('模块数量与打开转储时不一致，拒绝合并本页')
  const {modules,missing,total,offset,nextOffset}=batch
  if(query.moduleId){
    // 原生单模块查询的 total 为 1，练习回放保留模块总数。
    if(total!==(replay?original.loaded+original.unloaded:1)||offset||nextOffset!==null||
      missing.length||modules.length!==1||modules[0]!.id!==query.moduleId)
      throw new ModuleBindingError('单模块查询与请求目标不一致，未采纳')
    return
  }
  const end=nextOffset??total
  const indices=new Set([...missing,...modules.map(m=>m.index)])
  if(total!==original.loaded+original.unloaded||offset!==Number(query.offset??0)||
    end<offset||end>total||end-offset>Number(query.limit??256)||
    (nextOffset!==null&&(end<=offset||end>=total))||indices.size!==end-offset||
    indices.size!==missing.length+modules.length||[...indices].some(i=>i<offset||i>=end)) {
    throw new ModuleBindingError('模块分页边界不一致、索引重复或缺失，拒绝合并本页')
  }
}
function putModules(s:Sample,items:NativeModule[],ref:string) {
  // 连续整页只需检查新行。不要为每页重新构建、排序整个模块清单。
  const tail=s.modules.at(-1)?.index??-1
  const rows=[...items].sort((a,b)=>a.index-b.index)
  const replacing=rows.length&&rows[0]!.index<=tail
  if(replacing&&rows.length!==1)throw new ModuleBindingError('模块页与已确认的范围重叠，拒绝合并')
  const position=replacing?s.modules.findIndex(m=>m.id===rows[0]!.id):-1
  const original=s.open?.value
  for(const m of rows) {
    const old=s.modules[position]
    if(!original||m.id!=='m'+m.index||m.index>=original.loaded+original.unloaded||m.loaded!==(m.index<original.loaded)||
      !m.size||BigInt(m.base)+BigInt(m.size)!==BigInt(m.end)||old&&!sameImage(old,m))
      throw new ModuleBindingError('模块编号、地址范围或映像身份不一致，无法沿用原有归属')
    if(old?.pdbGuid&&m.pdbGuid&&(old.pdbGuid!==m.pdbGuid||old.pdbAge!==m.pdbAge))
      throw new ModuleBindingError('模块的预期 PDB 身份已变更，请重新核对符号目录')
  }
  if(replacing&&position===-1)throw new ModuleBindingError('单模块编号未出现在原始清单中，拒绝合并')
  for(const m of rows)s.moduleRefs[m.id]=ref
  if(replacing)s.modules[position]=rows[0]!
  else s.modules.push(...rows)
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
function checkSchedule(p:NativeData['power'],rows:NativeThreads['threads']) {
  const row=rows.find(t=>addressKey(t.address)===powerAddress(p))
  if(!row||!p.detailed||p.threadState===undefined||row.state===undefined)return
  if(p.threadState!==row.state||row.state===5&&p.threadWaitReason!==undefined&&
    row.waitReason!==undefined&&p.threadWaitReason!==row.waitReason)
    throw new ThreadBindingError('同一线程对象的调度状态或等待原因与既有记录冲突，未采纳')
}

function checkPowerScene(s:Sample,value:NativeData['power'],item:Evidence) {
  if(value.subtype!==subtype(s))throw new ThreadBindingError('电源现场的子类型与停止参数不一致')
  if(value.threadObject!==undefined){
    if((value.threadObject==='verified')!==!!value.threadId||
      value.threadId&&!powerThreadVerified(s,value)||
      !value.threadId&&(value.threadState!==undefined||value.threadWaitReason!==undefined)||
      value.subtype===4&&(!value.blockedThread||BigInt(value.blockedThread)!==BigInt(s.open!.value.args[2]!)))
      throw new ThreadBindingError('线程对象核验与停止参数、线程编号或状态不一致，未采纳')
    if(value.threadObject==='unavailable'||value.subtype===4&&value.threadObject!=='verified')item.coverage='partial'
  }
  if(value.pdoCheck!==undefined) {
    if(value.subtype!==3||pdoCheck(s,value)!==value.pdoCheck)
      throw new ModuleBindingError('PDO 核验与停止参数、活动 IRP 设备或附加链不一致，未采纳')
    if(value.pdoCheck!=='matched')item.coverage='partial'
  }
}

function checkFaultScene(s:Sample,value:NativeData['fault'],item:Evidence) {
  if((value.nullExecution||BigInt(value.ip)===0n)&&!nullExecution(s,value))
    throw new ModuleBindingError('零地址执行与停止参数、异常记录或保存的控制上下文不一致，未采纳')
  const status=accessStatus(s,value)
  if(value.inPageStatus||value.ioStatus||value.ioCategory||isInPage(s)&&value.access){
    if(!isInPage(s)||!value.inPageStatus||value.accessStatus!==undefined||status==='unverified'||
      (status!=='verified'&&(value.access!==undefined||value.accessAddress!==undefined||value.detailed))||
      (value.inPageStatus==='verified'?!pageFailure(s,value):value.ioStatus!==undefined||value.ioCategory!==undefined))
      throw new ModuleBindingError('页面调入记录的访问或下层状态与现场不符，未采纳')
    if(value.inPageStatus==='invalid_status')item.coverage='partial'
  }
  if(value.accessStatus!==undefined&&(value.accessStatus!==status||status!=='verified'&&
    (value.access!==undefined||value.accessAddress!==undefined||value.detailed)))
    throw new ModuleBindingError('访问类型或目标与已核验的异常记录不一致，未采纳')
  if(value.nullExecution||status&&status!=='verified')item.coverage='partial'
}

function checkPowerDetails(s:Sample,value:NativeData['power']) {
  const prior=s.power?.value
  if(!value.detailed||!canPowerDetails(s,value)||!prior||
    value.subtype===3&&prior.requestThread&&addressKey(value.requestThread)!==addressKey(prior.requestThread)||
    value.threadState!==undefined&&!value.threadId||value.threadWaitReason!==undefined&&value.threadState!==5)
    throw new ThreadBindingError('追加电源操作与已核验的请求或线程不一致，未采纳')
  checkSchedule(value,s.threads?.value.threads??[])
  if(value.subtype!==3)return
  const fresh=requestSites({...s,power:{ref:s.power!.ref,value}})
  for(const {layer} of requestSites(s)) {
    const match=fresh.find(site=>site.layer.index===layer.index)?.layer
    if(!match||match.moduleId!==layer.moduleId||match.current!==layer.current||match.minor!==layer.minor||
      addressKey(match.device)!==addressKey(layer.device))
      throw new ModuleBindingError('追加的电源操作无法复核原请求槽、设备或模块身份，未采纳')
  }
  for(const row of value.layers) {
    if(row.targetState!==undefined&&!targetLabel(row)||
      (row.completionMapping==='unique')!==!!row.completionModuleId||
      row.completionMapping==='unique'&&s.moduleCoverage==='complete'&&
        !mappedModule(s,row.completionRoutine,row.completionMapping,row.completionModuleId)||
      row.completionMapping!==undefined&&!addressKey(row.completionRoutine))
      throw new ModuleBindingError('电源目标或回调指针与其映射结果不一致，未采纳')
  }
}
function checkFaultDetails(s:Sample,value:NativeData['fault']) {
  const prior=s.fault?.value
  if(!value.detailed||!value.targetClass||!value.targetPage||!value.targetMapping||!canFaultDetails(s,value)||
    !prior||isInPage(s)&&(!prior.inPageStatus||prior.detailed&&prior.ioStatus!==value.ioStatus)||value.access!==prior.access||BigInt(value.accessAddress!)!==BigInt(prior.accessAddress!))
    throw new ModuleBindingError('追加目标与原异常记录或访问类型不一致，未采纳')
  const address=BigInt(value.accessAddress!)
  const expected=!address?'zero':address<0x10000n?'low':
    address>=0xffff800000000000n&&address!==0xffffffffffffffffn?'kernel':'other'
  if(expected!==value.targetClass||(expected==='kernel')===(value.targetPage==='not_checked')||
    (value.targetMapping==='unique')!==!!value.targetModuleId||
    value.targetMapping==='unique'&&s.moduleCoverage==='complete'&&
      !mappedModule(s,value.accessAddress,value.targetMapping,value.targetModuleId)||
    value.targetMapping==='missing'&&s.modules.some(m=>m.loaded&&address>=BigInt(m.base)&&address<BigInt(m.end)))
    throw new ModuleBindingError('访问目标与地址类别、映射或字节检查结果不一致，未采纳')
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
    delete s.actions[actionKey({sample:s.id,op:'powerDetails'})]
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
  if(p)checkSchedule(p,rows)
  if(p?.threadId&&(rebound&&rebound!==p.threadId||threads.some(t=>t.id===p.threadId&&addressKey(t.address)!==address))) {
    throw new ThreadBindingError('线程编号与请求引用的对象地址冲突，拒绝合并本页')
  }
  // 完成全部一致性检查后再更新当前视图，错误响应只进入证据历史。
  if(!threads.length){
    item.coverage='absent'
    if(s.threads?.value.threads.length)return
  }
  if(!o.offset) {
    s.threadRefs={}
    for(const key of Object.keys(s.actions))if(key.startsWith('threads|'))delete s.actions[key]
  }
  for(const t of rows)(s.threadRefs??={})[t.id]=item.id
  s.threadInstance=item.instance
  s.threads={ref:item.id,value:{...o,offset:0,threads}}
  if(s.power&&p&&rebound&&!p.threadId) {
    const candidate={...p,threadId:rebound}
    // 旧版 /3 从已读 IRP 的请求关联地址恢复临时 ID，仅供点查；不会继承类型核验或持锁职责。
    const legacyRequest=p.subtype===3&&p.threadObject===undefined&&!!addressKey(p.irp)&&
      addressKey(p.irp)===addressKey(s.open?.value.args[3])
    if(legacyRequest||powerThreadVerified(s,candidate))s.power={ref:s.power.ref,value:candidate}
  }
}
function assign(s:Sample,d:NativeResult,item:Evidence,command?:Query) {
  if(!d.ok)return
  const ref=item.id
  switch(d.op){
    case 'open':s.open={ref,value:d.data as NativeData['open']};break
    case 'modules':{
      const batch=d.data as NativeData['modules']
      checkModulePage(s,batch,item.source==='replay',command)
      putModules(s,batch.modules,ref)
      break
    }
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
      }
      checkPowerScene(s,value,item)
      if(command?.op==='power'&&command.detail==='operation')checkPowerDetails(s,value)
      if(value.threadId)s.threadInstance=item.instance
      s.power={ref,value}
      break
    }
    case 'fault':{
      const value=d.data as NativeData['fault']
      checkFaultScene(s,value,item)
      if(command?.op==='fault'&&command.detail==='operation')checkFaultDetails(s,value)
      s.fault={ref,value}
      break
    }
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
      if(!value.frames.length){
        // 调试器可成功执行取栈请求但未读到任何帧。不能用空结果替换已取得的栈。
        item.coverage='absent'
        break
      }
      s.stacks=s.stacks.filter(st=>st.value.threadId!==value.threadId)
      s.stacks.push({value,ref})
      break
    }
    case 'threads':putThreads(s,d.data as NativeThreads,item,command);break
    case 'lookup':{
      const value=d.data as NativeData['lookup']
      if(command?.op!=='lookup'||value.moduleId!==command.moduleId||value.kind!==command.kind||
        value.name!==command.name||value.field!==command.field)
        throw new ModuleBindingError('符号查询与请求的模块、类型或成员不同，未采纳')
      s.lookups.push({ref,value})
      break
    }
    case 'reload':{
      const {module}=d.data as NativeData['reload']
      if(command?.op!=='reload'||module.id!==command.moduleId)throw new ModuleBindingError('重载响应与请求目标不一致，未采纳')
      putModules(s,[module],ref)
      break
    }
  }
}
const rowToStep=(e:Evidence,cache:boolean,action:Action,purpose:string):Step=>({
  sample:e.target,title:e.title,purpose,outcome:e.detail,source:cache?'existing':e.source==='replay'?'replay':'new',refs:[e.id],ms:cache?0:e.elapsedMs,action
})
// 合成快照中明确未保存的交接区间可复用，避免在同一份回放上重复查询。
const reusable=(e:Evidence)=>e.coverage==='complete'||e.coverage==='partial'||e.op==='wait'&&e.coverage==='absent'

export interface CollectorConfig {
  pool?:EnginePool
  progress?:Progress
  latency?:number
}
export type SymbolPaths=Pick<Sample,'roots'|'publicSymbols'|'publicRoots'>
function pathKey(path:string) { return path.replace(/[\\/]+$/,'').toLowerCase() }
function uniqueDirs(items:string[]) {
  return [...new Map(items.map(dir=>[pathKey(dir),dir])).values()]
}
function symbolPath(settings:SymbolPaths) {
  const privateDirs=uniqueDirs(settings.roots)
  const publicDirs=settings.publicSymbols?settings.publicRoots??[]:[]
  const all=uniqueDirs([...privateDirs,...publicDirs]).map(path=>filePath(path,true))
  if(privateDirs.length>20)throw new Error('每个样本最多配置 20 个私有符号目录')
  if(all.some(p=>p.length<=3))throw new Error('请使用具体子目录，不允许把整个磁盘加入符号路径')
  if(all.length>32||Buffer.byteLength(all.join(';'),'utf8')>16*1024)
    throw new Error('符号目录合计超过调试器的 32 项或 16 KiB UTF-8 路径限制，请缩短目录或减少数量')
  return all
}
function installView(target:Sample,next:Sample) {
  // 保留工作区持有的 Sample 引用，同时删除新一代不再拥有的可选字段。
  for(const key of Object.keys(target))if(!Object.hasOwn(next,key))Reflect.deleteProperty(target,key)
  Object.assign(target,next)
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
    const queryDetail=command?.op==='power'||command?.op==='fault'?command.detail??'basic':undefined
    const item=this.journal.add(s.id,{
      op,title,instance,purpose,replaces,coverage:completeness,source:this.file.replay?'replay':'dbgeng',
      ...(queryDetail&&{queryDetail}),
      detail:detail+(result.reason&&result.reason!==detail?' · '+result.reason:''),elapsedMs:result.elapsedMs
    },{command:command??{op:'open'},response:result})
    try {
      assign(s,result,item,command)
    }catch(error){
      if(!(error instanceof ThreadBindingError||error instanceof ModuleBindingError))throw error
      // 原始响应已由 Journal 保留。不能把拒绝合并的一次查询记为一条成功加一条失败。
      item.coverage='failed'
      item.detail=error.message
    }
    if(!reusable(item))delete item.replaces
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
    if(s.symbolSnapshot)throw new Error(s.symbolSnapshot.reason)
    const paths=await Promise.all(symbolPath(s).map(localDirectory))
    const {engine,opened}=await pool.open(s,paths,signal)
    if(opened) {
      const original=s.open
      const before=original?.value
      if(opened.ok&&before&&(opened.data.code!==before.code||opened.data.args.join()!==before.args.join()||before.build!==opened.data.build||
        opened.data.loaded!==before.loaded||opened.data.unloaded!==before.unloaded||opened.data.dumpClass!==before.dumpClass)) {
        pool.close(s.id)
        const detail='重开后的现场身份冲突，已终止本次调查'
        this.journal.add(s.id,{op:'reopen',title:'恢复调试会话',source:'dbgeng',coverage:'failed',instance:engine.instance,
          detail,elapsedMs:opened.elapsedMs},{command:{op:'open'},response:opened})
        throw new ModuleBindingError(detail)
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
  // 会话维护与主动调查分别留证。只处理本次动作需要的单个模块，不扫描历史匹配列表或自动重放整轮初查。
  private async restoreSymbol(s:Sample,command:Query,engine:Engine,signal:AbortSignal) {
    if(!s.modules.length)return
    let target:string|undefined
    if((command.op==='lookup'&&command.kind!=='export')||(command.op==='modules'&&command.moduleId))target=command.moduleId
    else if((command.op==='threads'&&!Number(command.offset))||command.op==='power') {
      const kernel=s.modules.filter(m=>m.loaded&&/^(ntoskrnl|ntkrnlmp|ntkrnlpa|ntkrpamp)\.exe$/i.test(m.name))
      if(kernel.length===1)target=kernel[0]!.id
    } else if(command.op==='fault')target=s.fault?.value.moduleId
    else if(command.op==='stack'&&specialStack(command.threadId)) {
      target=s.stacks.find(st=>st.value.threadId===(command.threadId??'current'))?.value.frames[0]?.moduleId
    }
    if(!target)return
    const prior=s.modules.find(m=>m.id===target&&m.loaded&&m.symbolState==='matched')
    const last=prior&&this.file.evidence.find(e=>e.id===s.moduleRefs[prior.id])
    if(!prior||!last?.instance||last.instance===engine.instance)return
    const reason='先核实新进程中当前查询所需的符号，避免沿用上一进程的加载状态'
    const check=await this.read(s,{op:'modules',moduleId:target},'session-module','会话维护 · 核验 '+prior.name,
      signal,reason,last.id,engine)
    if(!check.result?.ok)throw new ModuleBindingError(check.item.detail)
    const now=s.modules.find(m=>m.id===target)!
    if(now.symbolState==='matched'||now.symbolState==='mismatch'||now.symbolState==='error')return
    if(now.candidatePdbGuid&&prior.pdbGuid&&(now.candidatePdbGuid!==prior.pdbGuid||now.candidatePdbAge!==prior.pdbAge))return
    const loaded=await this.read(s,{op:'reload',moduleId:target},'session-reload','会话维护 · 恢复 '+prior.name,
      signal,'仅尝试恢复此前已匹配且本次仍需使用的本机符号',check.item.id,engine)
    if(!loaded.result?.ok)throw new ModuleBindingError(loaded.item.detail)
  }
  private async refreshStackSymbol(s:Sample,stack:NativeData['stack'],engine:Engine,signal:AbortSignal) {
    if(!s.modules.length)return
    const resolved=new Set(stack.frames.filter(f=>f.mapping==='unique'&&f.symbol).map(f=>f.moduleId))
    const changed=s.modules.find(m=>resolved.has(m.id)&&(m.symbolState==='deferred'||m.symbolState==='not_attempted'))
    if(!changed)return
    await this.read(s,{op:'modules',moduleId:changed.id},'symbol-refresh','会话维护 · 复核 '+changed.name,signal,
      '栈展开后出现新的符号标签，复核延迟加载状态',s.moduleRefs[changed.id],engine)
  }
  private async read(s:Sample,command:Query,op:string,title:string,signal:AbortSignal,purpose?:string,replaces?:string,
    maintenance?:Engine):Promise<{item:Evidence,result?:NativeResult}> {
    signal.throwIfAborted()
    let instance=''
    let recorded:Evidence|undefined
    const start=Date.now()
    try {
      const engine=maintenance??await this.connect(s,signal)
      instance=engine?.instance??'practice'
      command=bindThreadQuery(s,command,instance)
      if(engine&&!maintenance)await this.restoreSymbol(s,command,engine,signal)
      const result=engine?await engine.run(command,signal):await exerciseRead(s,command,signal,this.options.latency)
      if(engine)await verifyStamp(s.file)
      if(result.op==='reload'&&result.ok&&s.threadInstance)detachThreads(s)
      const item=this.record(s,op,title,result,instance,purpose,replaces,command)
      recorded=item
      if(result.op==='stack'&&result.ok&&engine){
        const stack=result.data as NativeData['stack']
        if(!stack.contextRestored)this.options.pool?.close(s.id)
        else if(item.coverage!=='failed')await this.refreshStackSymbol(s,stack,engine,signal)
      }
      return {item,result:item.coverage==='failed'&&result.ok?undefined:result}
    } catch(error) {
      // 栈已经取回且留证后，随后的自动复核若被取消，不得再生成一条虚假的栈失败记录。
      if(recorded){
        if(signal.aborted)return {item:recorded}
        throw error
      }
      const item=this.journal.add(s.id,{op,title,purpose,instance,source:this.file.replay?'replay':'dbgeng',
        detail:errorText(error),coverage:signal.aborted?'cancelled':'failed',elapsedMs:Date.now()-start},{command,error:errorText(error)})
      if(signal.aborted)throw error
      return {item,result:undefined}
    }
  }
  async run(action:Action,purpose:string,signal:AbortSignal,force=false):Promise<Step> {
    signal.throwIfAborted()
    const s=requireSample(this.file,action.sample)
    const a=allowed(s,action,!!this.file.replay)
    const previousGeneration=s.threadGeneration??0
    const key=actionKey(a)
    const prior=this.file.evidence.find(e=>e.id===s.actions[key]&&reusable(e))
    if(!prior)delete s.actions[key]
    if(!force&&prior)return rowToStep(prior,true,a,purpose)
    // 空清单不能成为成功缓存，但再次解释同一页时应引用原始缺口。手动重查仍会进入调试器。
    if(!force&&a.op==='threads'&&!a.offset&&s.threads&&!s.threads.value.threads.length){
      const rows=this.file.evidence.filter(e=>e.id===s.threads!.ref)
      const e=rows.length===1?rows[0]:undefined
      if(e?.op==='threads'&&e.target===s.id&&e.epoch===s.epoch&&e.coverage==='absent'&&
        e.instance&&e.instance===s.threadInstance&&e.source===(this.file.replay?'replay':'dbgeng')&&
        e.threadProbe?.generation===previousGeneration&&'offset' in e.threadProbe&&e.threadProbe.offset===0)
        return rowToStep(e,true,a,purpose)
    }
    const title=actionNames[a.op]
    this.progress(s.id,title)
    let entry:Evidence
    if(a.op==='wait'&&this.file.replay) {
      const value=exerciseWait(s.id,this.file.replay)
      const owner=s.modules.find(m=>m.loaded&&m.name===value.owner)
      if(owner)value.binding=bindHandoff(s,owner.id)
      entry=this.journal.add(s.id,{op:a.op,title,detail:value.basis,source:'replay',coverage:value.state==='unknown'?(s.id==='A'?'absent':'partial'):'complete',purpose,replaces:prior?.id},value)
      s.waits={value,ref:entry.id}
    }else {
      const command=toQuery(a)
      // 基础动作的强制复查沿用已经核验的细项，避免用信息更少的快照覆盖现有证据。
      if(command.op==='power'&&s.power?.value.detailed&&canPowerDetails(s)||
        command.op==='fault'&&s.fault?.value.detailed&&canFaultDetails(s))command.detail='operation'
      const previous=command.op==='power'?s.power?.ref:command.op==='fault'?s.fault?.ref:undefined
      const {item}=await this.read(s,command,a.op,title,signal,purpose,previous??prior?.id)
      if((command.op==='power'||command.op==='fault')&&reusable(item)) {
        s.actions[actionKey({sample:s.id,op:command.op})]=item.id
        const detailKey=actionKey({sample:s.id,op:command.op==='power'?'powerDetails':'faultDetails'})
        if(command.detail)s.actions[detailKey]=item.id
        else delete s.actions[detailKey]
      }
      entry=item
    }
    // 失败不进入成功缓存。单独记录本代线程尝试，供自动调查跳过；手动重试仍直接执行。
    const staleStack=a.op==='stack'&&a.threadId&&!specialStack(a.threadId)&&!a.threadId.startsWith(generation(s))
    if(entry.instance&&entry.coverage!=='cancelled'){
      const generation=s.threadGeneration??0
      // 连接时可能已重开进程。旧编号和旧游标的绑定失败不能记到新代。
      if(a.op==='stack'&&a.threadId&&!specialStack(a.threadId)&&!staleStack&&previousGeneration===generation)
        entry.threadProbe={generation,threadId:a.threadId}
      if(a.op==='threads'&&(!a.offset||previousGeneration===generation))
        entry.threadProbe={generation,offset:a.offset??0}
    }
    if(staleStack)delete s.actions[key]
    else if(reusable(entry))s.actions[key]=entry.id
    // 若中断发生在栈后的符号复核，先同步已取得的栈，再向调查方传播取消。
    signal.throwIfAborted()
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
  private async identify(s:Sample,signal:AbortSignal,requested=false) {
    const t=Date.now()
    const issue='未能核对原件指纹。'
    let digest:string
    try {
      digest=await hashFile(s.file,signal,read=>this.progress(s.id,'核对文件指纹',read,s.file.bytes))
      signal.throwIfAborted()
    } catch(error) {
      const detail=signal.aborted?'指纹核验已取消，保留初查证据，稍后可从头补算。':issue+errorText(error)
      this.journal.add(s.id,{op:'hash',title:'未完成文件核验',detail,elapsedMs:Date.now()-t,
        coverage:signal.aborted?'cancelled':'failed',source:'file'},detail)
      if(!signal.aborted){
        if(!s.error||s.error.startsWith(issue))s.error=detail
        this.options.pool?.close(s.id)
      }
      // 单个样本的读错可独立记录。显式补算把问题交给用户，批量初查继续核对其余样本。
      if(requested)throw error
      return
    }
    const e=this.journal.add(s.id,{title:'核实原件身份',op:'hash',detail:'SHA-256 · '+digest,coverage:'complete',source:'file',
      elapsedMs:Date.now()-t},{sha256:digest,bytes:s.file.bytes})
    if(s.error?.startsWith(issue))delete s.error
    s.file.sha256=digest
    s.actions.hash=e.id
  }
  async fingerprint(s:Sample,signal:AbortSignal) {
    if(this.file.replay||this.file.lab||!s.open||!['ready','partial'].includes(s.status))
      throw new Error('仅支持对已完成初查的本机转储补算指纹')
    if(s.file.sha256)throw new Error('已有完整指纹，无需重复补算')
    signal.throwIfAborted()
    try {
      await this.identify(s,signal,true)
      return s.actions.hash
    } finally {
      revise(this.file,'补算文件指纹')
      this.journal.save()
    }
  }
  private finishBaseline(s:Sample,start:number) {
    s.coverageRefs=this.file.evidence.slice(start)
      .filter(e=>e.target===s.id&&e.epoch===s.epoch&&e.coverage!=='complete')
      .map(e=>e.id)
    s.status=s.moduleCoverage==='complete'&&!s.coverageRefs.length?'ready':'partial'
  }
  async initial(samples:Sample[],signal:AbortSignal) {
    for(const s of samples) {
      signal.throwIfAborted()
      s.status='opening'
      delete s.error
      delete s.coverageRefs
      this.progress(s.id,'打开转储')
      const start=this.file.evidence.length
      try {
        await this.connect(s,signal,true)
        if(!s.open)throw new Error('未获得停止参数')
        this.progress(s.id,'已读取停止参数')
        const code=s.open.value.code
        if([3,4].includes(subtype(s)??0))await this.run({sample:s.id,op:'power'},'根据电源子型定位请求或持锁线程',signal)
        await this.run({sample:s.id,op:'stack'},'保留当前线程与停止路径',signal)
        if(contextFamily(code))await this.run({sample:s.id,op:'exception'},'比较异常上下文与当前线程的调用路径',signal)
        if(s.power?.value.threadId)await this.run({sample:s.id,op:'stack',threadId:s.power.value.threadId},
          subtype(s)===3?'核对请求关联线程的执行路径':'定位持锁线程的等待路径',signal)
        // 展开栈可能实际加载延迟符号。只在展开后读取故障标签与全量模块页，避免二次扫描。
        if(faultFamily(code))await this.run({sample:s.id,op:'fault'},'将参数地址与可用的异常记录及上下文交叉核对',signal)
        this.progress(s.id,'已读取第一批证据')
        await this.modules(s,signal)
        if(this.file.replay&&s.id==='A')await this.run({sample:s.id,op:'wait'},'探测小型快照的队列覆盖',signal)
        this.finishBaseline(s,start)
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
      if(signal.aborted)break
      if(!s.open||this.file.replay||!['ready','partial'].includes(s.status)||s.file.sha256&&s.actions.hash)continue
      await this.identify(s,signal)
      revise(this.file,'文件身份核验')
      this.journal.save()
    }
    signal.throwIfAborted()
  }

  async retry(s:Sample,signal:AbortSignal) {
    if(this.file.replay)throw new Error('可重新创建练习查看初始状态')
    signal.throwIfAborted()
    if(s.file.sha256)await hashFile(s.file,signal,done=>this.progress(s.id,'重试前核对原件指纹',done,s.file.bytes))
    else await verifyStamp(s.file)
    signal.throwIfAborted()
    this.clear(s)
    delete s.symbolSnapshot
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
  async resymbol(s:Sample,ids:string[],signal:AbortSignal,reason:string,proposed?:SymbolPaths) {
    if(this.file.replay)throw new Error('合成快照没有可重新加载的 PDB')
    const desired=proposed??s
    const roots=uniqueDirs(desired.roots)
    const keep=s.roots.filter(path=>roots.some(dir=>pathKey(path)===pathKey(dir)))
    const keepCache=s.publicSymbols&&desired.publicSymbols&&
      (s.publicRoots??[]).every(path=>(desired.publicRoots??[]).some(dir=>pathKey(path)===pathKey(dir)))
    const revoked=keep.length<s.roots.length||s.publicSymbols&&!keepCache
    // 撤权先于任何目录检查、进程启动和文件操作。即便剩余目录失效或用户立即取消，也不回滚授权。
    if(revoked) {
      this.options.pool?.close(s.id)
      const row=this.journal.add(s.id,{op:'paths-revoked',title:'已撤回符号读取范围',source:'symbols',coverage:'complete',
        detail:'已关闭原调试会话，现有符号与现场仅供历史核对。'},{before:s.roots,after:keep,publicSymbols:keepCache})
      s.roots=keep
      s.publicSymbols=keepCache
      s.symbolSnapshot={ref:row.id,reason:'符号目录授权已撤回，当前仅显示上次成功的证据。请按现有目录重新加载符号后继续调查。'}
      this.journal.save()
    }
    const previous={...s}
    const draft:Sample={...s,roots,publicRoots:desired.publicRoots,publicSymbols:desired.publicSymbols,symbols:[...s.symbols]}
    delete draft.symbolSnapshot
    // 临时视图与当前工作区分离。失败时不暴露半页模块、临时线程号，也不覆盖当前判断。
    const start=this.file.evidence.length
    const versions=this.file.judgments.length
    const stage=new Journal({...this.file,samples:this.file.samples.map(item=>item===s?draft:item),evidence:[...this.file.evidence]})
    const candidate=new Collector(stage,this.options)
    const append=()=>{
      if(this.file.evidence.length!==start)throw new Error('案件已变化，不能合并本次符号记录')
      for(const row of stage.file.evidence.slice(start)) {
        this.file.evidence.push(row)
        this.journal.pending.set(row.id,stage.pending.get(row.id)!)
      }
    }
    let attached=false
    try {
      signal.throwIfAborted()
      symbolPath(draft)
      draft.roots=uniqueDirs(roots.map(path=>filePath(path,true)))
      if(!s.open)throw new Error('请先恢复该样本')
      await verifyStamp(s.file)
      signal.throwIfAborted()
      const changes=await candidate.rebuildSymbols(draft,ids,signal,reason,!!s.symbolSnapshot)
      signal.throwIfAborted()
      if(proposed)stage.add(s.id,{title:reason,detail:'私有目录 '+draft.roots.length+' 处 · '+(draft.publicSymbols?'已启用核验缓存':'仅本地指定目录'),
        op:'paths',source:'symbols',coverage:'complete'},{before:previous.roots,after:draft.roots,cache:draft.publicSymbols?draft.publicRoots:[]})
      append()
      attached=true
      installView(s,draft)
      revise(this.file,reason,[...changes,'仅采用新一代的调试记录。历史查询原文仍可追溯。'])
      this.journal.save()
    } catch(error) {
      this.options.pool?.close(s.id)
      if(attached) {
        installView(s,previous)
        this.file.judgments.length=versions
      } else if(this.file.evidence.length===start) append()
      // 未采用的有效回复可独立核对，但不是下一代的证据，不能占用去重键或替换成功记录。
      const attempted=stage.file.evidence.slice(start)
      for(const item of attempted) {
        item.epoch=s.epoch
        item.title='未采用 · '+item.title
        item.op='symbol-attempt-'+item.op
        delete item.replaces
      }
      const detail=errorText(error)+'。已保留上次调查视图。'+(s.symbolSnapshot?.reason??'')
      const failed=this.journal.add(s.id,{op:'symbol-rollback',title:'未切换符号环境',source:'symbols',
        coverage:signal.aborted?'cancelled':'failed',detail},{reason,attempted:attempted.map(row=>row.id),error:errorText(error),
        requested:{roots,publicSymbols:desired.publicSymbols},retained:{roots:s.roots,publicSymbols:s.publicSymbols}})
      if(s.symbolSnapshot)s.symbolSnapshot={...s.symbolSnapshot,ref:failed.id}
      this.journal.save()
      if(signal.aborted)signal.throwIfAborted()
      throw new Error(detail)
    }
  }
  private async rebuildSymbols(s:Sample,ids:string[],signal:AbortSignal,reason:string,permissionsChanged:boolean) {
    if(!s.open)throw new Error('请先恢复该样本')
    const original=s.open
    const old=new Map(s.modules.map(m=>[m.id,m]))
    const lookup=s.lookups
    const previousThread=s.threads
    const previousCoverage=s.moduleCoverage
    const previousFault=s.fault,previousPower=s.power
    const previousStacks=s.stacks.filter(st=>specialStack(st.value.threadId))
    const powerDetails=s.power?.value.detailed,faultDetails=s.fault?.value.detailed
    const previousWaits=s.waits
    const refs=s.moduleRefs
    const changes:string[]=[]
    const requested=new Set(ids)
    // 撤权和历史视图恢复只服从本次明确给出的范围。绝不沿用原目录或打开旧 PDB 路径。
    const dependencies=permissionsChanged?undefined:reloadDependencies(s)
    const earlier=s.open.value.code
    for(const id of requested)if(!old.get(id)?.loaded)throw new Error('只能重新加载已核实且处于加载状态的模块')
    this.clear(s)
    // connect 使用原有元数据核对全部停止参数、构建和模块数量，必须由新进程返回新的打开记录。
    s.open=original
    delete s.waits
    s.status='opening'
    delete s.error
    const start=this.file.evidence.length
    await this.connect(s,signal,true)
    if(!s.open||s.open===original||s.open.value.code!==earlier)throw new Error('无法恢复同一转储')
    // DbgEng 会话会缓存已经解析的模块和上下文。变更路径后新建进程，防止旧 PDB 污染新证据。
    await this.modules(s,signal)
    if(s.moduleCoverage==='failed'||previousCoverage==='complete'&&s.moduleCoverage!=='complete'||
      this.file.evidence.slice(start).some(e=>e.op==='modules'&&e.coverage==='failed'))
      throw new Error('重载后的模块清单不完整或读取失败')
    const current=new Map(s.modules.map(m=>[m.id,m]))
    for(const [id,before] of old) {
      const fresh=current.get(id)
      if(!fresh||!sameImage(before,fresh)||before.pdbGuid&&fresh.pdbGuid&&
        (before.pdbGuid!==fresh.pdbGuid||before.pdbAge!==fresh.pdbAge))
        throw new Error('重载后的模块映像或预期 PDB 身份发生变化')
    }
    // 新会话中有些模块会自动命中，有些在第一次展开之前仍处于延迟状态。
    // 仅补载未匹配的依赖，防止栈上没有该映像时丢失已核实的故障位置或 IRP 类型。
    const selection=[...requested]
    for(const id of dependencies?.keys()??[]){
      if(!requested.has(id)&&current.get(id)?.symbolState!=='matched')selection.push(id)
    }
    for(const [i,id] of selection.entries()){
      const before=old.get(id)!
      const m=s.modules.find(m=>m.id===id)
      if(!m||!sameImage(before,m)) throw new Error('模块映像身份发生变化，停止本次重载')
      const explicit=requested.has(id)
      const labelPrefix=explicit?'重载 ':'恢复依赖符号 · '
      this.progress(s.id,labelPrefix+m.name,i,selection.length)
      const purpose=explicit?reason:'新会话尚未匹配此前核实的现场或查询依赖，使用本次授权目录重新验证'
      const {item,result}=await this.read(s,{op:'reload',moduleId:id},'reload',labelPrefix+m.name,signal,purpose,refs[id])
      if(!result?.ok)throw new Error(item.detail)
      const after=s.modules.find(mod=>mod.id===id)
      // 可选的历史查询没有恢复时保留新证据并标记部分完成。核心依赖丢失则由外层原子回滚。
      if(!permissionsChanged&&before.symbolState==='matched'&&after?.symbolState!=='matched'&&
        (explicit||dependencies?.get(id)==='scene'))
        throw new Error(m.name+' 未能恢复先前已匹配的符号')
      const label=after?symbolNames[after.symbolState]:'未知'
      s.symbols.push({at:item.at,moduleId:id,ref:item.id,before,after,status:label,detail:item.detail})
      changes.push(s.id+' · '+m.name+' · '+symbolNames[before.symbolState]+' → '+label)
    }
    const recheck=(action:Action)=>this.run(action,'符号环境变化后复核现场',signal,true)
    if([3,4].includes(subtype(s)??0))await recheck({sample:s.id,op:'power'})
    if(powerDetails&&canPowerDetails(s))await recheck({sample:s.id,op:'powerDetails'})
    await recheck({sample:s.id,op:'stack'})
    if(contextFamily(earlier))await recheck({sample:s.id,op:'exception'})
    if(s.power?.value.threadId)await recheck({sample:s.id,op:'stack',threadId:s.power.value.threadId})
    if(faultFamily(earlier))await recheck({sample:s.id,op:'fault'})
    if(faultDetails&&canFaultDetails(s))await recheck({sample:s.id,op:'faultDetails'})
    if(previousThread)await recheck({sample:s.id,op:'threads'})
    const keys=new Set<string>()
    for(const entry of lookup.slice(-lookupWindow).reverse()){
      const {moduleId,kind,name,field}=entry.value
      const action:Action={sample:s.id,op:'lookup',moduleId,kind,name,field}
      const key=actionKey(action)
      if(!keys.has(key)&&s.modules.some(m=>m.id===moduleId&&m.loaded))await recheck(action)
      keys.add(key)
    }
    if(previousWaits&&previousWaits.value.origin==='manual')s.waits=previousWaits
    if(previousFault&&!s.fault||previousPower&&!s.power||
      previousStacks.some(old=>!s.stacks.some(next=>next.value.threadId===old.value.threadId)))
      throw new Error('重载后的现场缺失先前可读取的故障位置、请求或调用栈')
    this.finishBaseline(s,start)
    return changes
  }
}
