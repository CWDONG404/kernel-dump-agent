import assert from 'node:assert/strict'
import { test } from 'node:test'
import { allowance, exercisePolicy, fresh, practice, simulatedGateway } from '../scripts/v2-harness'
import { Investigator } from '../src/main/v2/agent'
import type { ModelReply } from '../src/main/v2/models'
import { decodePlan, preparePlan, type Plan } from '../src/main/v2/planning'

async function fixture(names=false) {
  const {file,collector}=await practice()
  const turn=await new Investigator(collector).ask({goal:'解释现有证据',scope:'B',method:'local',strategy:'D3'},fresh())
  const plan=preparePlan(file,turn,{...allowance.fields,names},true,8)
  const refs=[...plan.refs].slice(0,1)
  const alias=[...plan.aliases].find(([,name])=>name==='AsterFlt.sys')![0]
  function check(interpretation:string,change:Partial<Plan>={},tools=false) {
    const output={hypothesis:'保留上游问题的可能',test:'需要补充交接记录',select:[],refs,interpretation,...change}
    const reply:Pick<ModelReply,'toolCalls'|'text'>=tools
      ?{toolCalls:[{name:'submit_plan',arguments:output}],text:''}
      :{toolCalls:[],text:JSON.stringify(output)}
    return decodePlan(reply as ModelReply,plan,turn,8).output
  }
  return {check,alias,refs,plan}
}

test('中文否定、条件和待核查事项应当保留，模型可以指明有依据的候选',async()=>{
  const {check,alias}=await fixture()
  for(const text of [
    '不能据此确认根因。','没有足够的证据确认根因。','目前无法确认根因，尚不能确定责任。',
    '根因：尚未确认。','责任归属：待核实。','这不等于已确认根因。','不能仅据此确定责任。',
    '不宜仅凭当前调用栈直接认定责任驱动。','单个栈帧不足以证实根因。',
    '根因是否已确认？现有证据仍有缺口。','需要进一步确认根因。','确认根因仍需其他材料。',
    '已确认保存的指令地址，发生异常的模块并不一定是损坏来源。',
    '根因可能是对象生存期异常，需核对更早的写入记录。',alias+' 可能是根因，也可能只是受害者。',
    '不能确认 '+alias+' 就是根因。','不能据此确认根因是 '+alias+'。','请确认是否为根因。'
  ]) assert.doesNotThrow(()=>check(text),text)
  assert.match(check('优先核对 '+alias.toLowerCase()+' 的等待条件。').interpretation,/AsterFlt\.sys/)
})

test('单独、独立等修饰语不改变否定或肯定的方向，双重否定仍受限制',async()=>{
  const {check,alias}=await fixture()
  for(const [uncertain,assertion] of [
    ['这些线索不能单独确认责任，仍需对照复现。','这些线索能单独确认责任，仍需对照复现。'],
    ['现有观察不足以独立证明根因。','现有观察足以独立证明根因。'],
    ['尚不能据此单独确定责任驱动。','已经据此单独确定责任驱动。'],
    ['目前无法独立确认根因。','并非无法独立确认根因。'],
    ['不能单独确认责任。','不能单独确认责任，但根因就是 '+alias+'。']
  ] as const){
    assert.doesNotThrow(()=>check(uncertain),uncertain)
    assert.throws(()=>check(assertion),/归因/,assertion)
  }
})

test('否定不能掩护其他分句或其他字段中的断言、双重否定和虚构概率',async()=>{
  const {check,alias}=await fixture()
  for(const text of [
    '根因就是 '+alias,alias+' 确实是根因','已确定 '+alias+' 是根因。','责任已确认。',
    '不能据此确认根因，但 '+alias+' 就是元凶。','尚未证实根因，责任驱动是 '+alias,
    '不能确认现场且根因是 '+alias,
    '无法确认根因却已锁定责任模块。','尚未确认根因；根因是 '+alias,
    '不能据此确认根因。根因已证实。','无法复现，根因：'+alias,
    '并非不能确认根因。','不是无法确认根因。','不能不确定责任。',
    '无法确认根因，概率为 ９９．５％。','不能确认根因，根\u200b因是 '+alias
  ]) assert.throws(()=>check(text),/归因/,text)
  assert.throws(()=>check('不能确认根因。',{test:'确认根因'},true),/归因/)
  assert.throws(()=>check('根因是 '+alias,{hypothesis:'不能据此',test:'确认'}),/归因/)
})

test('拒绝未提供、未列入引用、越界或拼写伪装的内容，不用本地映射纵容模型猜中的名称',async()=>{
  const {check,plan,refs}=await fixture()
  const provided=[...plan.refs].find(id=>!refs.includes(id))!
  assert.ok(provided)
  for(const text of ['e9999','Ｅ９９９９','E\u200b9999',provided,'MOD_9999','未知驱动.sys','AsterFlt.sys'])
    assert.throws(()=>check('不能确认根因。'+text),/引用|归因/,text)
  assert.throws(()=>check('   '),/引用|归因/)
  assert.throws(()=>check('不能确认根因。',{refs:[]}),/引用/)
  assert.throws(()=>check('不能确认根因。',{refs:['E9999']}),/引用/)
  const named=await fixture(true)
  assert.doesNotThrow(()=>named.check('AsterFlt.sys 可能受上游影响，不能据此确认根因。'))
  assert.throws(()=>named.check('fakeAsterFlt.sys 也有嫌疑。'),/归因/)
})

for(const tools of [true,false])test('真实规划链保留中文否定意见并执行获准的后续检查 · '+(tools?'工具':'结构化'),async t=>{
  const {collector}=await practice()
  const {model,close}=await simulatedGateway(packet=>({
    ...exercisePolicy(packet),interpretation:'不能据此确认根因。还需要同一请求的交接记录。'
  }),tools)
  t.after(close)
  const turn=await new Investigator(collector,{model,consent:async()=>true}).ask({
    strategy:'D3',method:'model',goal:'如果是受害者',scope:'B',grant:allowance
  },fresh())
  assert.equal(turn.calls,2,turn.stop)
  assert.equal(turn.actions,1)
  assert.equal(turn.steps.some(s=>s.source==='denied'),false)
  assert.match(turn.modelNote!,/不能据此确认根因/)
  assert.ok(turn.modelRefs?.length)
})
