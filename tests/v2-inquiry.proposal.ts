// 功能冻结时未实现的专门提问路由草案。用 node --import tsx --test tests/*.proposal.ts 独立复核，结果见交付记录。
import assert from 'node:assert/strict'
import test from 'node:test'
import { fresh, practice } from '../scripts/v2-harness'
import { Investigator, type InvestigationInput } from '../src/main/v2/agent'
import { intent, options } from '../src/main/v2/reasoning'
import { activeSite } from '../src/shared/v2/handoff'

function check(goal: string, scope: InvestigationInput['scope'] = 'C'): InvestigationInput {
  return { scope, method: 'local', strategy: 'D3', goal }
}

test('请求交接与研发交接分开，同一目标的第二次追问解释已有记录', async () => {
  const { collector, file } = await practice()
  const agent = new Investigator(collector)
  const first = await agent.ask(check('请检查请求交接方向'), fresh())
  assert.deepEqual(
    first.steps.map((s) => s.action?.op),
    ['wait']
  )
  assert.match(first.answer, /交给下层|已向下|已转交/)
  assert(!first.answer.includes('缺陷单'))
  assert(first.refs.includes(file.samples[2]!.waits!.ref))
  const repeat = await agent.ask(check('核实请求是否已发送到下层'), fresh())
  assert.equal(repeat.actions, 0)
  assert.match(repeat.answer, /交给下层|已向下|已转交/)
  const report = await agent.ask(check('向研发交接时，还缺什么证据？'), fresh())
  assert.equal(report.actions, 0)
  assert.match(report.answer, /交接时附/)
})

test('明确问流向只用直接观测，反驳共同机制和另查线程保留其他工具', async () => {
  const { file, collector } = await practice()
  const goal = '请核对这两台请求是否已发送到下层'
  assert.deepEqual(
    options(file, 'BC', goal).map((x) => x.action.op),
    ['wait', 'wait']
  )
  const out = await new Investigator(collector).ask(check(goal, 'BC'), fresh())
  assert.equal(out.actions, 2)
  assert.match(out.answer, /B .*发送前/)
  assert.match(out.answer, /C .*(交给下层|已向下|已转交)/)
  for (const query of [
    '请找出反驳三台设备在同一过滤层发送前受阻的证据',
    '检查交接方向，也复查其他线程',
    '调查可能影响电源目标的上游驱动',
    '继续深入查明访问目标来源'
  ]) {
    assert(
      options(file, 'BC', query).some((o) => o.action.op === 'threads'),
      query
    )
  }
})

test('明确问交接时保留覆盖缺口，无记录时不从 IRP 位置推测方向', async () => {
  const { file, collector } = await practice()
  const engine = new Investigator(collector)
  const missing = await engine.ask(check('检查请求交接方向', 'A'), fresh())
  assert.equal(missing.actions, 1)
  assert.match(missing.answer, /覆盖不足|无法核实|无法确认/)
  assert(missing.refs.includes(file.samples[0]!.waits!.ref))
  delete file.replay
  assert.deepEqual(options(file, 'C', '核对请求交接方向'), [])
})

test('电源目标和完成例程由已核实请求槽回答，未取得直接证据时不改查无关线程', async () => {
  const { file, collector, journal } = await practice()
  const s = file.samples[1]!
  const layer = activeSite(s)!.layer
  const goal = '核实电源目标和完成例程'
  assert.deepEqual(options(file, 'B', goal), [])
  const m = s.modules[0]!
  s.power!.value.detailed = true
  Object.assign(layer, {
    powerStateType: 'device',
    targetState: 4,
    completionRoutine: m.base,
    completionMapping: 'unique',
    completionModuleId: m.id
  })
  s.power!.ref = journal.add(
    s.id,
    { op: 'powerDetails', source: 'replay', coverage: 'complete', title: '合成请求', detail: '' },
    s.power!.value
  ).id
  const result = await new Investigator(collector).ask(check(goal, 'B'), fresh())
  assert.equal(result.actions, 0)
  assert.match(result.answer, /D3/)
  assert(result.answer.includes(m.name))
  assert.match(result.answer, /不能证明.*执行/)
  assert(result.refs.includes(s.power!.ref))
  assert(result.refs.includes(s.moduleRefs[m.id]!))
  delete file.replay
  s.power!.value.detailed = false
  assert.deepEqual(
    options(file, 'B', goal).map((o) => o.action.op),
    ['powerDetails']
  )
  assert.deepEqual(options(file, 'B', '核对 PnP 持锁线程状态'), [])
})

test('访问类型指异常的操作，明确询问 PDB 字段仍交给符号工具', async () => {
  assert.notEqual(intent('请检查访问类型'), 'symbols')
  assert.equal(intent('需要什么 PDB 类型和字段来核对访问类型？'), 'symbols')
  const { file, collector } = await practice()
  const result = await new Investigator(collector).ask(check('请检查访问类型'), fresh())
  assert.match(result.answer, /不适用/)
  assert.equal(result.actions, 0)
  assert.deepEqual(options(file, 'B', '只核实访问类型'), [])
})
