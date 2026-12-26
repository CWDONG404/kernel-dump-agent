import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fresh, practice } from '../scripts/v2-harness'
import type { EnginePool, Query } from '../src/main/v2/bridge'
import { Collector } from '../src/main/v2/collector'
import { inspect } from '../src/main/v2/files'
import { Journal } from '../src/main/v2/journal'
import { describe, revise } from '../src/main/v2/judgment'
import { preparePlan } from '../src/main/v2/planning'
import { current, type CaseFile, type Sample, type Turn } from '../src/shared/v2/case'
import { compareHandoff } from '../src/shared/v2/handoff'
import { canFaultDetails, canPowerDetails, linkedThread } from '../src/shared/v2/operation'

const turn:Turn = {
  id:'test', at:'', goal:'核验线程和访问目标', scope:'all', method:'model', strategy:'D3', calls:0, actions:0,
  answer:'', refs:[], steps:[], hypotheses:[], startVersion:1, endVersion:1, stop:'', elapsedMs:0
}
function packet(file:CaseFile) {
  const {request}=preparePlan(file,turn,{question:false,names:false,versions:false},true,8)
  assert.doesNotMatch(request.user,/0xffff|0x000000|\.sys|ntoskrnl|\.pdb|D0 → D3/i)
  return JSON.parse(request.user).samples[1]
}

test('0x9F/3 请求槽失去归属时不能以停止 CPU 栈代替请求或已核实关联线程',async()=>{
  const {file}=await practice()
  const s=file.samples[1]!
  const before=describe(s)
  assert.ok(before.candidates.length)
  const p=s.power!.value
  assert.ok(s.stacks.some(st=>st.value.threadId==='current' && st.value.frames.length))
  p.layers=[]
  p.devices=[]
  p.threadObject='unavailable'
  assert.deepEqual(describe(s).candidates,[])
  assert.match(describe(s).gaps.join(' '),/当前 CPU.*请求/)
})

test('0x9F/4 参数指针、TRIAGE 签名和当前 CPU 栈均不能单独指认持锁线程', async()=>{
  const {file}=await practice()
  const s=file.samples[1]!, open=s.open!.value
  const pointer='0xffff840000002800'
  open.args=['0x4','0x258',pointer,'0xffff840000002700']
  s.power!.value={subtype:4, blockedThread:pointer, triageVerified:true, threadObject:'unavailable',
    parameterPages:{blockedThread:'captured',triage:'captured'},layers:[],devices:[]}
  const p=s.power!.value
  assert.ok(s.stacks[0]!.value.frames.some(f=>f.moduleId))
  const finding=describe(s)
  assert.equal(finding.level,'limited')
  assert.deepEqual(finding.candidates,[])
  assert.match(finding.gaps.join(' '),/线程对象/)
  assert.equal(canPowerDetails(s),false)
  assert.equal(packet(file).power.role,undefined)
  p.threadId='t0'
  s.threads={ref:s.stacks[0]!.ref,value:{scope:'current_only',total:1,offset:0,nextOffset:null,
    threads:[{id:'t0',current:true,address:pointer,state:5,waitReason:7}]}}
  assert.equal(linkedThread(s),undefined)
  assert.equal(packet(file).power.thread,undefined)
  assert.equal(packet(file).power.sameAddressOnly.thread,'T1')
  assert.match(describe(s).summary,/同址.*尚未核验类型/)
  assert.ok(describe(s).refs.includes(s.threads.ref))
  s.threads.value.threads[0]!.address='0x10'
  assert.equal(packet(file).power.sameAddressOnly,undefined)
  s.threads.value.threads[0]!.address=pointer
  p.threadObject='verified'
  assert.equal(describe(s).level,'linked')
  assert.equal(canPowerDetails(s),true)
  assert.equal(packet(file).power.role,'pnp_lock_holder')
  assert.equal(packet(file).power.sameAddressOnly,undefined)
  assert.equal(linkedThread(s)?.state,5)
  assert.equal(describe(s).candidates.length,0)
  s.stacks.push({...s.stacks[0]!,value:{...s.stacks[0]!.value,threadId:'t0'}})
  assert.ok(describe(s).candidates.some(c=>c.reason.includes('持锁线程')))
  p.blockedThread=open.args[2]='0x0'
  assert.equal(describe(s).level,'limited')
  assert.deepEqual(describe(s).candidates,[])
  assert.equal(packet(file).power.role,undefined)
})

function exception(s:Sample) {
  const ip=s.modules[1]!.base
  const ref=s.power!.ref
  delete s.power
  s.open!.value.code=0x7e
  s.open!.value.args=['0xffffffffc0000005',ip,'0xffff840000002100','0xffff840000002200']
  s.fault={ref,value:{ip,mapping:'unique',moduleId:'m1',contextIP:'match',savedIP:ip,
    exceptionRecord:'match',exceptionCode:'0xc0000005',exceptionAddress:ip}}
  return s.fault.value
}

test('0x7E 异常位置充分印证也不补写未知的 AV 操作或目标，兼容无标记的旧记录',async()=>{
  const {file}=await practice()
  const s=file.samples[1]!, f=exception(s)
  for(const status of [undefined,'missing_parameters','unknown_operation'] as const) {
    f.accessStatus=status
    const finding=describe(s)
    assert.equal(finding.level,'direct')
    assert.match(finding.gaps.join(' '),/访问违规/)
    assert.equal(canFaultDetails(s),false)
    assert.equal(packet(file).fault.access,undefined)
    assert.equal(packet(file).fault.accessStatus,status??'unverified')
  }
  f.access='write'
  f.accessAddress='0x0'
  assert.equal(canFaultDetails(s),false)
  assert.equal(packet(file).fault.access,undefined)
  f.accessStatus='verified'
  assert.equal(canFaultDetails(s),true)
  assert.equal(packet(file).fault.access,'write')
})

test('0x7E 零地址执行保留执行事实，排除当前栈和无关模块，必须完整核对上下文',async()=>{
  const {file}=await practice()
  const s=file.samples[1]!, f=exception(s)
  delete f.moduleId
  f.ip=f.savedIP=f.exceptionAddress=f.accessAddress=s.open!.value.args[1]='0x0'
  f.mapping='missing'
  f.access='execute'
  f.accessStatus='verified'
  f.nullExecution=true
  assert.match(describe(s).summary,/零地址执行/)
  assert.deepEqual(describe(s).candidates,[])
  assert.equal(canFaultDetails(s),true)
  assert.equal(packet(file).fault.nullExecution,true)
  f.savedIP='0x10'
  assert.equal(canFaultDetails(s),false)
  assert.equal(packet(file).fault.nullExecution,undefined)
  assert.deepEqual(describe(s).candidates,[])
  delete s.fault
  assert.deepEqual(describe(s).candidates,[])
})

test('0x9F/3 已核验 IRP 保留独立关联，PDO 未见或缺页时不凭交接标注合并或排除',async()=>{
  const {file,collector}=await practice('counterexample')
  const b=file.samples[1]!,c=file.samples[2]!
  for(const sample of ['B','C'] as const)await collector.run({sample,op:'wait'},'验证交接',fresh())
  const p=b.power!.value
  const active=p.layers[0]!
  const base=p.layers.at(-1)!
  p.devices=[{...base,index:0,current:false}]
  for(const status of ['not_seen','incomplete'] as const){
    p.pdoCheck=status
    revise(file,'核对 PDO')
    const finding=describe(b)
    assert.equal(finding.level,'linked')
    assert.match(finding.gaps.join(' '),status==='not_seen'?/PDO.*未见/:/PDO.*未能完整/)
    assert.ok(finding.refs.includes(b.power!.ref))
    assert.equal(packet(file).power.pdoCheck,status)
    assert.equal(compareHandoff(b,c).comparable,false)
    assert.equal(current(file)!.pairs[2]!.kind,'unknown')
  }
  p.pdoCheck='matched'
  // 相同模块不能掩盖对象不同。
  p.devices.push({...active,index:1,device:base.device})
  assert.notEqual(packet(file).power.pdoCheck,'matched')
  assert.equal(compareHandoff(b,c).comparable,false)
  p.devices[1]!.device=active.device
  assert.equal(packet(file).power.pdoCheck,'matched')
  assert.equal(compareHandoff(b,c).comparable,true)
})

test('补查响应与其结构化字段矛盾时保留原视图，每次仅新增一条可回溯的失败记录',async t=>{
  const {file}=await practice()
  delete file.replay
  const s=file.samples[1]!
  const root=resolve('.tmp')
  await mkdir(root,{recursive:true})
  const dir=await mkdtemp(join(root,'v2-scene-'))
  t.after(async()=>{
    assert.equal(dirname(dir),root)
    await rm(dir,{recursive:true,force:true})
  })
  const path=join(dir,'generated.dmp')
  const head=Buffer.alloc(104)
  head.write('PAGEDU64')
  head.writeUInt32LE(0x8664,0x30)
  await writeFile(path,head)
  s.file=await inspect(path)
  const journal=new Journal(file)
  let data:unknown
  const engine={instance:'practice',run:async(q:Query)=>({
    id:'scene',op:q.op,data,ok:true,complete:true,output:'合成异常回复',elapsedMs:1
  })}
  const collector=new Collector(journal,{pool:{open:async()=>({engine})} as unknown as EnginePool})
  async function rejected(op:'fault'|'power',response:unknown,message:RegExp) {
    data=response
    const before=structuredClone(s[op]), first=file.evidence.length
    const step=await collector.run({sample:s.id,op},'复核现场',fresh(),true)
    assert.deepEqual(s[op],before)
    assert.equal(file.evidence.length,first+1)
    const entry=file.evidence[first]!
    assert.equal(entry.coverage,'failed')
    assert.match(entry.detail,message)
    assert.equal(entry.replaces,undefined)
    assert.deepEqual(step.refs,[entry.id])
    assert.deepEqual(JSON.parse(journal.raw(entry.id)).response.data,JSON.parse(JSON.stringify(data)))
  }
  const p=s.power!.value
  await rejected('power',{...p,devices:[],pdoCheck:'matched'},/PDO/)
  await rejected('power',{...p,requestThread:'0x3333',threadId:'t0',threadObject:'unavailable'},/线程对象/)
  const f=exception(s)
  await rejected('fault',{...f,accessStatus:'unknown_operation',access:'write',accessAddress:'0x0'},/访问类型/)
  await rejected('fault',{...f,ip:'0x0',nullExecution:true,accessStatus:'verified',access:'execute',
    accessAddress:'0x0'},/零地址执行/)
})
