import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { exercisePolicy, fresh, simulatedGateway, type SyntheticInput } from '../scripts/v2-harness'
import { Investigator, type AgentHooks, type InvestigationInput } from '../src/main/v2/agent'
import { Collector } from '../src/main/v2/collector'
import { addSample, Journal, summary } from '../src/main/v2/journal'
import { createExercise } from '../src/main/v2/replay'
import { Vault } from '../src/main/v2/vault'
import { Workspace, type Host } from '../src/main/v2/workspace'
import type { CaseFile, GrantInput, IndexRow, PermissionPreview } from '../src/shared/v2/case'

const broad:GrantInput={
  fields:{names:true,versions:true,question:false},pause:false,requests:6,bytes:160000
}
const narrow:GrantInput={
  fields:{names:false,versions:false,question:false},pause:false,requests:2,bytes:72000
}
const input:InvestigationInput={goal:'请解释已有证据',scope:'all',strategy:'D3',method:'model'}
const once=(p:SyntheticInput)=>({...exercisePolicy(p),select:[]})
const consent=async()=>true

async function setup(t:TestContext,grant=broad,single=false) {
  const {model,bodies,close}=await simulatedGateway(once)
  t.after(close)
  const file=createExercise('similar')
  if(single)file.samples=file.samples.slice(0,1)
  const vault=new Vault<CaseFile,IndexRow>(':memory:')
  t.after(()=>vault.close())
  vault.create(file,summary(file))
  const journal=new Journal(file,vault)
  const collector=new Collector(journal)
  await collector.initial(file.samples,fresh())
  const agent=(hooks:AgentHooks={})=>new Investigator(collector,{model,consent,...hooks})
  const first=await agent().ask({...input,grant},fresh())
  assert.equal(first.calls,1,first.stop)
  assert.equal(bodies.length,1)
  const saved=()=>vault.load(file.id)
  assert.equal(saved().grant?.remaining,grant.requests-1)
  return {model,bodies,file,journal,agent,saved}
}

test('工作台重设期间旧授权已提交撤销，拒绝后普通提问与关闭重开均不能沿用',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'kda-grant-synthetic-'))
  const {model,bodies,close}=await simulatedGateway(once)
  const host:Host={choose:async()=>[],output:async()=>true,locate:()=>{},license:async()=>{},enhance:async()=>undefined}
  const keys={seal:(s:string)=>Buffer.from(s),open:(b:Uint8Array)=>Buffer.from(b).toString()}
  const start=()=>{
    const vault=new Vault<CaseFile,IndexRow>(join(dir,'fixture.sqlite'),keys)
    const app=new Workspace(dir,vault,model,host,()=>{})
    return {app,vault}
  }
  let session=start()
  t.after(async()=>{session.app.close();await close();await rm(dir,{recursive:true,force:true,maxRetries:4})})
  async function authorize(grant:GrantInput,allow:boolean,check?:(p:PermissionPreview)=>void) {
    const {app}=session
    const pending=app.request({op:'ask',input:{...input,grant}})
    for(let n=0;n<100&&!app.snapshot().preview;n++)await delay(10)
    const p=app.snapshot().preview
    assert.ok(p)
    check?.(p)
    assert.ok((await app.request({op:'consent',id:p.id,allow})).ok)
    await pending
  }
  await session.app.request({op:'demo',branch:'similar'})
  const id=session.app.snapshot().file!.id
  await authorize(broad,true)
  assert.match(bodies[0]!,/AsterFlt/)
  const first=session.vault.load(id)
  assert.equal(first.grant?.remaining,5)
  await authorize(narrow,false,p=>{
    assert.equal(session.app.snapshot().file?.grant,undefined)
    assert.equal(session.vault.load(id).grant,undefined,'预览弹窗未答复时已持久化撤销')
    assert.match(p.budget!,/旧授权已撤销.*本次新授权上限 2 次.*历史预扣 1 次/)
    assert.ok(p.budget!.includes(first.sends[0]!.request.bytes+' B'))
    assert.doesNotMatch(p.payload,/AsterFlt|26100/)
  })
  assert.match(session.app.snapshot().file!.turns.at(-1)!.stop,/拒绝发送/)
  const assertBlocked=async()=>{
    await session.app.request({op:'ask',input})
    const file=session.vault.load(id)
    assert.equal(file.grant,undefined)
    assert.equal(file.sends.length,1)
    assert.equal(file.turns.at(-1)?.calls,0)
    assert.match(file.turns.at(-1)!.stop,/授权/)
    assert.equal(bodies.length,1)
  }
  await assertBlocked()
  session.app.close()
  session=start()
  assert.ok((await session.app.request({op:'open',id})).ok)
  await assertBlocked()
})

for(const stage of ['settings','prepare','budget','cancel','fallback'] as const){
  test('重设遇到 '+stage+' 时没有旧范围回退，账目与发送次数不变',async t=>{
    const {agent,saved,file,model,bodies}=await setup(t)
    let prompts=0,prepared=0
    let revokedAtSettings=false
    const guarded=agent({
      model:{
        getSettings:async()=>{
          revokedAtSettings=!saved().grant
          const settings=await model.getSettings()
          return stage==='settings'?{...settings,capabilities:null}:settings
        },
        prepare:async request=>{
          prepared++
          if(stage==='prepare')throw new Error('合成准备失败')
          return model.prepare(request)
        },
        send:(request,signal)=>model.send(request,signal)
      },
      consent:async()=>{prompts++;return true}
    })
    const result=await guarded.ask({...input,method:stage==='fallback'?'local':'model',
      grant:stage==='budget'?{...narrow,bytes:4096}:narrow},stage==='cancel'?AbortSignal.abort():fresh())
    assert.equal(revokedAtSettings,!['cancel','fallback'].includes(stage))
    assert.equal(prepared,stage==='budget'||stage==='prepare'?1:0)
    assert.equal(prompts,0)
    assert.equal(result.calls,0)
    if(stage==='budget')assert.match(result.stop,/预算/)
    if(stage==='cancel')assert.match(result.stop,/取消/)
    assert.equal(file.grant,undefined)
    assert.equal(saved().grant,undefined)
    assert.equal((await agent().ask(input,fresh())).calls,0)
    assert.equal(saved().sends.length,1)
    assert.equal(bodies.length,1)
  })
}

test('相同范围重申授权也要重新预览，正常复用只消耗原余额，不自动延长或续额',async t=>{
  const {agent,saved,file,bodies}=await setup(t,narrow)
  const previews:PermissionPreview[]=[]
  const reviewer=agent({consent:async p=>{previews.push(p);return true}})
  const restart=await reviewer.ask({...input,grant:narrow},fresh())
  const replacement=saved().grant!
  assert.equal(previews.length,1)
  assert.equal(replacement.remaining,narrow.requests-1)
  assert.equal(replacement.byteBalance,narrow.bytes-restart.bytes!)
  assert.equal(Date.parse(replacement.expires)-Date.parse(replacement.created),8*3600000)
  const second=await reviewer.ask(input,fresh())
  assert.equal(file.grant?.expires,replacement.expires)
  assert.equal(file.grant?.remaining,0)
  assert.equal(file.grant?.byteBalance,replacement.byteBalance-second.bytes!)
  const exhausted=await reviewer.ask(input,fresh())
  assert.match(exhausted.stop,/预算/)
  assert.equal(exhausted.calls,0)
  assert.equal(previews.length,1)
  assert.equal(bodies.length,3)
  assert.equal(saved().sends.length,3)
})

test('重设成功只保存新样本与字段范围，拒绝越界后的后续请求',async t=>{
  const {agent,saved,bodies}=await setup(t)
  const reset=await agent().ask({...input,scope:'B',grant:narrow},fresh())
  assert.equal(reset.calls,1)
  assert.deepEqual(saved().grant?.scope,['B'])
  assert.deepEqual(saved().grant?.fields,narrow.fields)
  assert.doesNotMatch(bodies[1]!,/AsterFlt|26100/)
  const blocked=await agent().ask({...input,scope:'A'},fresh())
  assert.match(blocked.stop,/授权/)
  assert.equal(blocked.calls,0)
  assert.equal(bodies.length,2)
  assert.equal(saved().grant,undefined)
})

test('授权后新增样本，以及预览等待中新增样本，都不能沿用全案授权',async t=>{
  for(const pending of [false,true]){
    const {agent,file,saved,bodies,journal}=await setup(t,broad,true)
    function add(){
      addSample(file,{...file.samples[0]!.file,name:'新增合成样本'})
      journal.save()
    }
    if(pending){
      const stale=await agent({consent:async()=>{add();return true}}).ask({...input,grant:narrow},fresh())
      assert.equal(stale.calls,0)
      assert.match(stale.stop,/样本/)
    }else add()
    assert.equal(saved().grant,undefined)
    for(const scope of ['B','all'] as const)assert.equal((await agent().ask({...input,scope},fresh())).calls,0)
    assert.equal(bodies.length,1)
  }
})

test('原文复核期间余额变化、授权到期或被撤销，均不能继续发送',async t=>{
  for(const kind of ['balance','expired','revoked'] as const){
    const {agent,file,bodies}=await setup(t,{...broad,fields:{...broad.fields,question:true}})
    const blocked=await agent({consent:async()=>{
      if(kind==='balance')file.grant!.byteBalance=0
      if(kind==='expired')file.grant!.expires=new Date(0).toISOString()
      if(kind==='revoked')delete file.grant
      return true
    }}).ask(input,fresh())
    assert.equal(blocked.calls,0)
    assert.match(blocked.stop,/授权/)
    assert.equal(bodies.length,1)
    assert.equal(file.sends.length,1)
  }
})

test('撤销存盘失败则不准备请求，预扣落盘失败则不进入发送且撤销新授权',async t=>{
  const {agent,file,saved,bodies,journal}=await setup(t)
  const save=journal.save.bind(journal)
  journal.save=()=>{throw new Error('模拟存储不可用')}
  let prompts=0
  const investigator=agent({consent:async()=>{prompts++;return true}})
  await assert.rejects(investigator.ask({...input,grant:narrow},fresh()),/无法保存旧授权/)
  assert.equal(prompts,0)
  assert.equal(file.grant,undefined)
  assert.equal(bodies.length,1)
  journal.save=()=>{
    if(file.sends.at(-1)?.status==='sending')throw new Error('模拟预扣失败')
    save()
  }
  save()
  const rejected=await investigator.ask({...input,grant:narrow},fresh())
  assert.match(rejected.stop,/预扣/)
  assert.equal(prompts,1)
  assert.equal(saved().grant,undefined)
  assert.equal(saved().sends.at(-1)?.status,'failed')
  assert.equal(bodies.length,1)
})
