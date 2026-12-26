import assert from 'node:assert/strict'
import test from 'node:test'
import { fresh, practice } from '../scripts/v2-harness'
import { allowed } from '../src/main/v2/collector'
import { Journal } from '../src/main/v2/journal'
import { compareFaultSites, otherThreadHit, revise } from '../src/main/v2/judgment'
import { preparePlan } from '../src/main/v2/planning'
import { hypotheses, options } from '../src/main/v2/reasoning'
import { project } from '../src/main/v2/reports/projection'
import { current, type CaseFile, type Sample, type Turn } from '../src/shared/v2/case'
import { buildGraph } from '../src/shared/v2/graph'
import { activeSite, compareHandoff, deviceModule } from '../src/shared/v2/handoff'
import { observationView } from '../src/shared/v2/module-record'
import { accessModule, callbackModule, canFaultDetails, canPowerDetails, linkedThread, targetLabel } from '../src/shared/v2/operation'

const turn:Turn = {
  id:'synthetic',at:'',goal:'比较共同机制 TRACE_PRIVATE',scope:'all',method:'model',strategy:'D3',calls:0,actions:0,
  answer:'',refs:[],steps:[],hypotheses:[],startVersion:1,endVersion:1,stop:'',elapsedMs:0
}
function packet(file:CaseFile) {
  const { request, refs } = preparePlan(file,turn,{question:false,names:false,versions:false},true,8)
  assert.doesNotMatch(request.user,/TRACE_PRIVATE|0xffff|0x000000|\.sys|ntoskrnl|26100|D0 → D3|AsterFlt|OrbitBus|msdia|completionRoutine|\.pdb/i)
  return { data: JSON.parse(request.user), refs }
}

function setTarget(file:CaseFile,s:Sample,state:number) {
  const layer = activeSite(s)!.layer
  s.power!.value.detailed=true
  layer.powerStateType='device'
  layer.targetState=state
  layer.completionRoutine=s.modules[0]!.base
  layer.completionMapping='unique'
  layer.completionModuleId=s.modules[0]!.id
  s.power!.ref=new Journal(file).add(s.id,{op:'powerDetails',source:'replay',coverage:'complete',title:'合成请求细项',detail:''},s.power!.value).id
  return layer
}

test('同名同阶段的交接须先核验追加目标，不把 D3/D0 的差异用作发送前反证', async () => {
  const { file,collector }=await practice('counterexample')
  const b=file.samples[1]!,c=file.samples[2]!
  for(const sample of ['B','C'] as const) await collector.run({sample,op:'wait'},'验证交接',fresh())
  revise(file,'对照基线')
  assert.equal(current(file)!.pairs[2]!.kind,'separate')
  setTarget(file,b,4)
  assert.equal(compareHandoff(b,c).comparable,false)
  const maybe=setTarget(file,c,1)
  revise(file,'请求目标不同')
  const relation=compareHandoff(b,c)
  assert.equal(relation.target,'different')
  assert.equal(relation.comparable,false)
  assert.equal(current(file)!.pairs[2]!.kind,'unknown')
  const claim=hypotheses(file,'all').find(h=>h.id==='PBC')!
  assert.equal(claim.verdict,'blocked')
  assert.deepEqual([claim.support,claim.against],[[],[]])
  const { data }=packet(file)
  assert.equal(data.pairs[2].handoff.target,'different')
  assert.deepEqual(data.samples.slice(1).map((s:{ power:{ layers:{target:string}[] } })=>s.power.layers[0]!.target),['D3','D0'])
  assert.match(project(file).pairs.find(pair=>pair.name==='B / C')!.observation,/目标状态不同/)
  maybe.targetState=4
  assert.equal(compareHandoff(b,c).comparable,true)
  maybe.powerStateType='system'
  assert.equal(targetLabel(maybe),'S3')
  assert.equal(compareHandoff(b,c).comparable,false)
  maybe.powerStateType='device'
  maybe.targetState=8
  assert.equal(targetLabel(maybe),undefined)
  assert.equal(compareHandoff(b,c).comparable,false)
})

test('只在本地已匹配内核符号和有效请求满足时允许追加，不接受任意地址、槽位或线程',async()=>{
  const {file}=await practice()
  const s=file.samples[1]!
  assert(canPowerDetails(s))
  const action={sample:s.id,op:'powerDetails'} as const
  assert.throws(()=>allowed(s,action,true))
  assert.deepEqual(allowed(s,action,false),action)
  for(const fields of [{address:'0x1'},{slot:2},{threadId:'t0'},{moduleId:'m0'}])
    assert.throws(()=>allowed(s,{...action,...fields},false))
  assert(!options(file,'all','继续调查').some(item=>item.action.op==='powerDetails'))
  s.modules[0]!.symbolState='exports'
  assert(!canPowerDetails(s))
  assert.throws(()=>allowed(s,action,false))
  s.modules[0]!.symbolState='matched'
  s.power!.value.irp='0x1'
  assert(!canPowerDetails(s))
})

test('无效设备基址和错误的 IRP 槽位不能生成模块关系、回调或调查候选',async()=>{
  const {file}=await practice()
  const s=file.samples[1]!,layer=setTarget(file,s,4)
  const p=s.power!.value
  p.devices=[{...layer,driverStart:s.modules[0]!.base}]
  p.layers=[{...layer,major:0x00}]
  assert.equal(activeSite(s),undefined)
  const graph=buildGraph(file,'B','detail')
  assert(graph.nodes.some(n=>n.kind==='irp'))
  assert(!graph.edges.some(e=>['驱动对象','回调地址落在','请求关联','当前位置关联'].includes(e.label)))
  assert(!revise(file,'重验槽位').findings[1]!.candidates.some(c=>c.role==='request'))
})

test('附加设备独立核对 DriverStart、设备地址、加载身份和本代模块凭据，不借用同名模块',async()=>{
  const {file}=await practice()
  const s=file.samples[1]!, p=s.power!.value, device=p.devices[0]!
  const original=s.moduleRefs[device.moduleId!]!
  const resolve=()=>deviceModule(observationView(file,s),p.devices[0]!)
  assert.equal(resolve()?.id,device.moduleId)
  for(const change of [{driverStart:undefined},{driverStart:'0x124'},{device:'0x0'},{reason:'缺页'},{module:'Other.sys'}]){
    p.devices[0]={...device,...change}
    assert.equal(resolve(),undefined)
  }
  p.devices[0]=device
  s.moduleRefs[device.moduleId!]=s.open!.ref
  assert.equal(resolve(),undefined)
  s.moduleRefs[device.moduleId!]=original
  const loaded=resolve()!
  s.modules.push({...loaded})
  assert.equal(resolve(),undefined)
  assert.equal(activeSite(s),undefined)
})

test('回调只在唯一范围内归属，截断、重叠或越界均不向模型和图谱输出归属边',async()=>{
  const {file}=await practice()
  const s=file.samples[1]!,layer=setTarget(file,s,4)
  assert.equal(callbackModule(s,layer)?.id,'m0')
  const hasEdge=()=>buildGraph(file,'B','detail').edges.some(e=>e.label==='回调地址落在')
  assert(hasEdge())
  const projected=packet(file).data.samples[1]
  assert.match(projected.power.layers[0].callback,/^MOD_\d+$/)
  assert.equal(projected.power.layers[0].callback,projected.stacks[0].paths[0])
  assert.notEqual(projected.power.layers[0].callback,projected.power.layers[0].module)
  layer.completionRoutine=s.modules[0]!.end
  assert.equal(callbackModule(s,layer),undefined)
  assert(!hasEdge())
  layer.completionRoutine=s.modules[0]!.base
  s.moduleCoverage='partial'
  assert.equal(callbackModule(s,layer),undefined)
  assert.equal(packet(file).data.samples[1].power.layers[0].callback,undefined)
  assert(!hasEdge())
  s.moduleCoverage='complete'
  s.modules.push({...s.modules[0]!,id:'m8',index:8})
  assert.equal(callbackModule(s,layer),undefined)
  assert(!hasEdge())
})

test('额外线程帧独立核对页号、映像和地址，不能升级为归因或等待关系',async()=>{
  const {file,collector}=await practice()
  const s=file.samples[1]!
  const before=current(file)!.findings[1]!.candidates[0]!.level
  await collector.run({sample:'B',op:'threads'},'验证页',fresh())
  await collector.run({sample:'B',op:'stack',threadId:'t1'},'验证其他线程',fresh())
  const item=s.stacks.find(st=>st.value.threadId==='t1')!
  const hit=otherThreadHit(s)!
  assert.equal(hit.frame.moduleId,'m1')
  assert(hit.refs.includes(item.ref))
  assert(hit.refs.includes(s.threadRefs!.t1!))
  revise(file,'其他线程出现同一模块')
  assert.equal(current(file)!.findings[1]!.candidates[0]!.level,before)
  const claim=hypotheses(file,'B').find(h=>h.id==='TB')!
  assert.equal(claim.verdict,'supported')
  assert.match(claim.next,/不能证明/)
  const { data,refs }=packet(file)
  const projection=data.samples[1]
  assert.equal(projection.otherThreadFrame.thread,'T2')
  assert.equal(projection.otherThreadFrame.index,1)
  assert.equal(projection.otherThreadFrame.module,projection.power.layers[0].module)
  assert(projection.otherThreadFrame.refs.every((id:string)=>refs.has(id)))
  const row=s.threads!.value.threads[1]!
  s.power!.value.requestThread=row.address
  s.power!.value.threadId=row.id
  row.waitReason=7
  assert.equal(otherThreadHit(s),undefined)
  assert.equal(linkedThread(s)?.waitReason,7)
  assert.equal(packet(file).data.samples[1].power.state,5)
  row.state=2
  assert.equal(linkedThread(s)?.waitReason,undefined)
  assert.equal(packet(file).data.samples[1].threads.rows.find((t:{thread:string})=>t.thread==='T2').waitReason,undefined)
  delete s.power!.value.threadId
  row.state=5
  item.value.frames[1]!.ip=s.modules[1]!.end
  assert.equal(otherThreadHit(s),undefined)
})

test('0x7E 需要访问违规原始记录相符。跨样本比较只公开映像、位置和异常的关系',async()=>{
  const {file}=await practice()
  const [a,b]=file.samples as [Sample,Sample,...Sample[]]
  for(const s of [a,b]){
    const location=s.modules[1]!,target=s.modules[2]!
    delete s.power
    const open=s.open!.value
    open.code=0x7e
    open.args[0]='0xffffffffc0000005'
    open.args[1]=location.base
    const ref=new Journal(file).add(s.id,{op:'faultDetails',source:'replay',coverage:'complete',title:'合成访问细项',detail:''},{}).id
    s.fault={ref,value:{
      ip:location.base,rva:'0x0',moduleId:location.id,mapping:'unique',exceptionRecord:'match',exceptionCode:'0xc0000005',
      exceptionAddress:location.base,contextIP:'match',access:'write',accessAddress:target.base,detailed:true,
      targetClass:'kernel',targetPage:'unavailable',targetMapping:'unique',targetModuleId:target.id
    }}
    assert(canFaultDetails(s))
    assert.equal(accessModule(s)?.id,'m2')
    assert.deepEqual(allowed(s,{sample:s.id,op:'faultDetails'},false),{sample:s.id,op:'faultDetails'})
  }
  assert.equal(compareFaultSites(a,b)?.rvaAligned,true)
  const f=b.fault!.value
  f.rva='0x4'
  assert.equal(compareFaultSites(a,b)?.rvaAligned,false)
  f.rva='0x0'
  b.modules[1]!.pdbKey='TRACE_PRIVATE'
  assert.equal(packet(file).data.pairs[0].fault.imageCompatible,false)
  f.contextIP='mismatch'
  assert(!canFaultDetails(b))
  assert.throws(()=>allowed(b,{sample:b.id,op:'faultDetails'},false))
  assert(!accessModule(b))
  f.contextIP='match'
  f.accessAddress='0x0'
  assert(canFaultDetails(b))
  f.exceptionCode='0xc0000096'
  assert(!canFaultDetails(b))
})
