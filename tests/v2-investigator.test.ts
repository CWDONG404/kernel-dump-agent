import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Investigator, type InvestigationInput } from '../src/main/v2/agent'
import { current, type PermissionPreview } from '../src/shared/v2/case'
import { allowance, exercisePolicy, fresh, practice, simulatedGateway } from '../scripts/v2-harness'

const base:InvestigationInput={scope:'all',method:'model',goal:'请尝试推翻这几次蓝屏属于同一缺陷的解释，案号 MARKER_42',strategy:'D3',grant:allowance}
const approved=async()=>true
for(const [scenario,result] of [['counterexample','separate'],['similar','joint'],['partial','unknown']] as const){
  test('本地规则 · '+scenario+' 的证据增量、动态选择、停止与复用',async()=>{
    const {collector,file}=await practice(scenario)
    const agent=new Investigator(collector)
    const turn=await agent.ask({...base,method:'local'},fresh())
    assert.equal(turn.method,'local')
    assert.equal(turn.actions,2)
    assert.equal(turn.calls,0)
    assert.deepEqual(turn.steps.map(s=>s.sample),['B','C'])
    assert.match(turn.steps[1]!.purpose,/B/)
    assert.equal(current(file)!.pairs[2]!.kind,result)
    assert.equal(turn.hypotheses.find(h=>h.id==='PBC')?.verdict,result==='separate'?'challenged':result==='joint'?'supported':'blocked')
    assert.ok(turn.endVersion>turn.startVersion)
    const size=file.evidence.length
    const explain=await agent.ask({...base,goal:'为什么你这么判断？',method:'local'},fresh())
    assert.equal(explain.actions,0)
    assert.equal(file.evidence.length,size)
    const other=await agent.ask({...base,goal:'帮我继续检查其他线程',method:'local'},fresh())
    assert.equal(other.actions,7)
    assert.ok(other.steps.some(s=>s.action?.threadId==='t1'))
    const repeated=await agent.ask({...base,goal:'再查其他线程',method:'local'},fresh())
    assert.equal(repeated.actions,0)
    assert.match(repeated.answer,/栈中出现/)
    assert.doesNotMatch(repeated.answer,/→/)
  })
}
for(const tools of [true,false])test('模型规划 · '+(tools?'函数':'结构化')+' 可见新证据后再选样本，预览、作用域与发送字节一致',async t=>{
  const {collector,file,journal}=await practice()
  const {model,bodies,close}=await simulatedGateway(exercisePolicy,tools)
  t.after(close)
  const capabilities=(await model.getSettings()).capabilities!
  assert.equal(capabilities.tools,tools)
  assert.equal(capabilities.structured,true)
  const previews:PermissionPreview[]=[]
  const agent=new Investigator(collector,{model,consent:async p=>{previews.push(p);return true}})
  const turn=await agent.ask(base,fresh())
  assert.equal(turn.calls,3,turn.stop)
  assert.equal(turn.actions,2)
  assert.equal(current(file)!.pairs[2]!.kind,'separate')
  assert.equal(file.sends.length,3)
  assert.equal(file.grant!.remaining,0)
  assert.equal(previews.length,1)
  assert.equal(previews[0]!.payload,bodies[0])
  assert.deepEqual(previews[0]!.modelPolicy,{
    fresh:true,replacing:false,pause:false,question:false,requests:allowance.requests,
    byteBalance:allowance.bytes,bytes:Buffer.byteLength(bodies[0]!),mode:tools?'tools':'structured',
    outputTokens:1000,hours:8,expires:undefined,previous:undefined
  })
  assert.equal(Date.parse(file.grant!.expires)-Date.parse(file.grant!.created),8*3600000)
  for(const [i,sent] of file.sends.entries()){
    assert.equal(sent.request.mode,tools?'tools':'structured')
    assert.equal(sent.status,'completed')
    assert.equal(journal.raw(sent.ref),bodies[i])
    assert.doesNotMatch(journal.raw(sent.ref),/AsterFlt|MARKER_42|待机恢复|2\.4\.8|26100|0xffff|counterexample|OrbitBus/i)
    assert.equal(sent.request.bodySha256,sent.receipt?.bodySha256)
  }
  assert.doesNotMatch(bodies[0]!,/"state":"queued"/)
  assert.match(bodies[1]!,/queued/)
  assert.match(bodies[2]!,/forwarded/)
  const exhausted=await agent.ask({...base,grant:undefined},fresh())
  assert.equal(exhausted.calls,0)
  assert.equal(bodies.length,3)
  assert.match(exhausted.stop,/预算/)
})
test('拒发不联网，逐次授权第二轮拒绝后保留第一轮新观察，不使用过期意见',async t=>{
  const {collector,file}=await practice()
  const {model,bodies,close}=await simulatedGateway()
  t.after(close)
  const reviews:PermissionPreview[]=[]
  const denied=await new Investigator(collector,{model,consent:async()=>false}).ask(base,fresh())
  assert.equal(denied.calls,0)
  assert.equal(bodies.length,0)
  const agent=new Investigator(collector,{model,consent:async p=>reviews.push(p)===1})
  const turn=await agent.ask({...base,grant:{...allowance,pause:true,fields:{question:true,names:true,versions:true}}},fresh())
  assert.equal(turn.calls,1)
  assert.equal(turn.modelNote,undefined)
  assert.match(turn.stop,/拒绝/)
  assert.match(bodies[0]!,/MARKER_42/)
  assert.match(bodies[0]!,/AsterFlt/)
  assert.match(bodies[0]!,/26100/)
  assert.equal(file.grant?.remaining,2)
  assert.equal(reviews[0]!.modelPolicy?.fresh,true)
  assert.equal(reviews[0]!.modelPolicy?.pause,true)
  assert.equal(reviews[1]!.modelPolicy?.fresh,false)
  assert.equal(reviews[1]!.modelPolicy?.pause,true)
  assert.equal(reviews[1]!.modelPolicy?.expires,file.grant?.expires)
  assert.equal(reviews[1]!.modelPolicy?.requests,2)
  assert.equal(reviews[1]!.modelPolicy?.byteBalance,allowance.bytes-Buffer.byteLength(bodies[0]!))
  assert.equal(reviews[1]!.modelPolicy?.bytes,Buffer.byteLength(reviews[1]!.payload))
  assert.equal(file.samples[2]!.waits,undefined)
})
test('单样本不泄漏其他样本，变更范围需要重新授权',async t=>{
  const {collector}=await practice()
  const {model,bodies,close}=await simulatedGateway()
  t.after(close)
  const agent=new Investigator(collector,{model,consent:approved})
  const t1=await agent.ask({...base,scope:'B'},fresh())
  assert.equal(t1.actions,1)
  const p=JSON.parse(JSON.parse(bodies[0]!).messages[1].content)
  assert.deepEqual(p.samples.map((x:{sample:string})=>x.sample),['B'])
  assert.equal(p.pairs,undefined)
  const t2=await agent.ask({...base,scope:'all',grant:undefined},fresh())
  assert.equal(t2.calls,0)
  assert.match(t2.stop,/授权/)
})
test('同一案件可复用额度，每条新问题原文仍须单独核准，不会随匿名选项自动脱敏',async t=>{
  const {collector,file}=await practice()
  const {model,bodies,close}=await simulatedGateway()
  t.after(close)
  const approvals:PermissionPreview[]=[]
  let approve=true
  const agent=new Investigator(collector,{model,consent:async preview=>{
    approvals.push(preview)
    return approve
  }})
  const grant={...allowance,requests:10,bytes:180000,fields:{...allowance.fields,question:true}}
  const first=await agent.ask({...base,grant},fresh())
  assert.equal(first.calls,3)
  assert.equal(approvals.length,1)
  assert.equal(approvals[0]?.payload,bodies[0])
  assert.match(approvals[0]!.detail,/不会自动移除/)
  assert.match(approvals[0]!.budget!,/下个问题原文需重新确认/)
  assert.equal(file.grant?.remaining,7)
  approve=false
  const other=await agent.ask({...base,grant:undefined,goal:'新增问题 LOCAL_ONLY_817'},fresh())
  assert.equal(other.calls,0)
  assert.match(other.stop,/拒绝/)
  assert.equal(approvals.length,2)
  assert.match(approvals[1]!.payload,/LOCAL_ONLY_817/)
  assert.equal(approvals[1]!.modelPolicy?.question,true)
  assert.equal(approvals[1]!.modelPolicy?.pause,false)
  assert.equal(approvals[1]!.modelPolicy?.requests,7)
  assert.equal(approvals[1]!.modelPolicy?.byteBalance,file.grant?.byteBalance)
  assert.equal(file.grant?.remaining,7)
  assert.equal(file.sends.length,3)
  approve=true
  const final=await agent.ask({...base,grant:undefined,goal:'另外说明 QUESTION_909'},fresh())
  assert.equal(final.calls,1)
  assert.equal(approvals.length,3)
  assert.equal(approvals[2]!.payload,bodies[3])
  assert.match(bodies[3]!,/QUESTION_909/)
  assert.doesNotMatch(bodies.join(' '),/LOCAL_ONLY_817/)
  assert.equal(file.grant?.remaining,6)
})
test('改为一次授权时独立显示新额度、已撤销状态与历史预扣，拒绝后不发出新请求',async t=>{
  const {collector,file}=await practice()
  const {model,bodies,close}=await simulatedGateway()
  t.after(close)
  const previews:PermissionPreview[]=[]
  const agent=new Investigator(collector,{model,consent:async p=>previews.push(p)===1})
  await agent.ask({...base,grant:{...allowance,requests:6}},fresh())
  assert.equal(file.grant?.remaining,3)
  const second=await agent.ask({...base,grant:{...allowance,requests:1}},fresh())
  const policy=previews[1]!.modelPolicy!
  assert.equal(policy.fresh,true)
  assert.equal(policy.replacing,true)
  assert.equal(policy.requests,1)
  assert.deepEqual(policy.previous,{requests:3,bytes:bodies.reduce((n,body)=>n+Buffer.byteLength(body),0)})
  assert.equal(file.grant,undefined)
  assert.equal(second.calls,0)
  assert.equal(bodies.length,3)
})
test('未启用问题原文时，复用案件范围仅发送问题类别，原始文字不进入历史投影',async t=>{
  const {collector}=await practice()
  const {model,bodies,close}=await simulatedGateway()
  t.after(close)
  let count=0
  const agent=new Investigator(collector,{model,consent:async()=>++count===1})
  const first=await agent.ask({...base,grant:{...allowance,requests:8,bytes:160000}},fresh())
  const next=await agent.ask({...base,grant:undefined,goal:'标记 LOCAL_ONLY_913'},fresh())
  assert.equal(first.calls,3)
  assert.equal(next.calls,1)
  assert.equal(count,1)
  assert.doesNotMatch(bodies.join(' '),/LOCAL_ONLY_913|MARKER_42/)
})
for (const [title,patch] of [
  ['伪造证据',{refs:['E9998']}],['未授权动作',{select:['shell']}],['重复动作',{select:['K1','K1']}],
  ['编造驱动',{interpretation:'根因是 FakeDriver.sys'}],['虚假归因',{interpretation:'确认根因，99%'}]
] as const) test('模型边界 · '+title,async t=>{
  const {collector,file}=await practice()
  const {model,close}=await simulatedGateway(packet=>({...exercisePolicy(packet),...structuredClone(patch),...('select'in patch?{select:[...patch.select]}:{}),...('refs'in patch?{refs:[...patch.refs]}:{})} as ReturnType<typeof exercisePolicy>))
  t.after(close)
  const turn=await new Investigator(collector,{model,consent:approved}).ask(base,fresh())
  assert.equal(turn.actions,0)
  assert.equal(turn.calls,1)
  assert.equal(turn.modelNote,undefined)
  assert.equal(current(file)!.pairs[2]!.kind,'similar')
  assert.equal(turn.steps[0]!.source,'denied')
})
test('失败、撤销与用户取消均不自动重试或产生确定归因',async t=>{
  const {collector,file}=await practice()
  const {model,bodies,close}=await simulatedGateway(()=>new Response('unavailable',{status:503}))
  t.after(close)
  const turn=await new Investigator(collector,{model,consent:approved}).ask(base,fresh())
  assert.equal(turn.calls,1)
  assert.equal(bodies.length,1)
  assert.equal(file.sends[0]!.status,'failed')
  assert.equal(file.sends[0]!.receipt?.httpStatus,503)
  assert.equal(file.grant!.remaining,2)
  assert.match(turn.stop,/本地判断/)
  const ctrl=new AbortController()
  const second=await new Investigator(collector,{model,consent:async()=>{ctrl.abort();return true}}).ask(base,ctrl.signal)
  assert.equal(second.calls,0)
  assert.equal(bodies.length,1)
  assert.match(second.stop,/取消/)
})
test('模型可以选择非固定顺序，别名必须区分同名 .sys 和 .dll',async t=>{
  const {collector,file}=await practice()
  const c=file.samples[2]!
  c.modules[2]!.name='AsterFlt.dll'
  const {model,bodies,close}=await simulatedGateway(packet=>({...exercisePolicy(packet),
    interpretation:'目前无法确认根因，尚不能确定责任。',select:packet.samples[2]!.queue?[]:[packet.choices.find(o=>o.actions[0]?.op==='wait'&&o.actions[0]?.sample==='C')!.id]}))
  t.after(close)
  const turn=await new Investigator(collector,{model,consent:approved}).ask(base,fresh())
  assert.equal(turn.steps.find(s=>s.action)?.sample,'C')
  assert.equal(file.samples[1]!.waits,undefined)
  assert.match(turn.modelNote!,/目前无法确认根因/)
  const p=JSON.parse(JSON.parse(bodies[0]!).messages[1].content)
  const rows=p.samples[2].power.layers
  assert.notEqual(rows[0].module,rows[1].module)
})
test('同批第一个动作完成后取消，不保留补查之前的模型意见',async t=>{
  const {collector,file}=await practice()
  const {model,close}=await simulatedGateway(p=>({...exercisePolicy(p),select:p.choices.filter(x=>x.actions[0]?.op==='wait').map(o=>o.id)}))
  t.after(close)
  const ctrl=new AbortController()
  const agent=new Investigator(collector,{model,consent:approved,update(turn){
    if(turn.steps.some(s=>s.action?.op==='wait'))ctrl.abort()
  }})
  const turn=await agent.ask(base,ctrl.signal)
  assert.match(turn.stop,/取消/)
  assert.equal(turn.modelNote,undefined)
  assert.equal(turn.modelRefs,undefined)
  assert.equal(file.samples[1]!.waits?.value.state,'queued')
  assert.equal(file.samples[2]!.waits,undefined)
})
