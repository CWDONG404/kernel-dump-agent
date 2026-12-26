import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Investigator } from '../src/main/v2/agent'
import { checkModelFacts } from '../src/main/v2/model-facts'
import { allowance, fresh, practice, simulatedGateway } from '../scripts/v2-harness'
import { choose } from '../scripts/v2-eval/service'
import { buildReport } from '../src/main/v2/reports'

async function ask(interpretation: string, onlyB = false) {
  const { file, collector } = await practice()
  const gateway = await simulatedGateway((packet) => {
    const plan = choose(packet)
    if (!plan.select.length) {
      plan.interpretation = interpretation
      if (onlyB) plan.refs = [packet.samples.find((s) => s.sample === 'B')!.queue!.ref]
    }
    return plan
  })
  try {
    const turn = await new Investigator(collector, { model: gateway.model, consent: async () => true }).ask(
      { scope: 'BC', goal: '这两次交接是否一致？', grant: allowance, method: 'model', strategy: 'D3' },
      fresh()
    )
    assert.equal(turn.modelNote, interpretation)
    assert.equal(turn.actions, 2)
    const [, b, c] = file.samples
    const rb = b!.waits!.ref,
      rc = c!.waits!.ref
    assert(turn.refs.includes(rb) && turn.refs.includes(rc))
    return { file, turn, rb, rc }
  } finally {
    await gateway.close()
  }
}

test('意见提及 C 却只引 B，核实 C 方向冲突和直接引用缺口，不能用本机引用拼齐模型依据', async () => {
  const { file, turn, rb, rc } = await ask('C 请求仍在发送前队列，支持和 B 合查。', true)
  assert.deepEqual(turn.modelRefs, [rb])
  assert(turn.localRefs?.includes(rc))
  const rows = turn.modelChecks!
  assert.equal(rows.length, 2)
  assert.equal(rows[0]!.sample, 'B')
  assert.equal(rows[0]!.cited, true)
  const c = rows[1]!
  assert.equal(c.sample, 'C')
  assert.equal(c.ref, rc)
  assert.equal(c.cited, false)
  assert.equal(c.mismatch, true)
  assert.match(c.observation, /下层/)
  assert(!turn.localRefs!.includes(file.samples[0]!.open!.ref))
  assert(!buildReport(file, {}).includes(turn.modelNote!))
})
test('真编号不能消除两份交接方向说反的提示，更新其他轮次不改写旧记录', async () => {
  const { file, turn } = await ask('B 已向下转交，C 仍排队，两份现场完全一致。')
  assert.deepEqual(
    turn.modelChecks?.map((c) => [c.cited, c.mismatch]),
    [
      [true, true],
      [true, true]
    ]
  )
  const old = structuredClone(turn.modelChecks)
  file.samples[2]!.waits!.value.state = 'unknown'
  assert.deepEqual(turn.modelChecks, old)
})
test('否定、待查和条件句不充当已确认断言，未检出矛盾也不标记“验证通过”', async () => {
  for (const text of [
    'B 仍在发送前队列，C 已交给下层。',
    'B 并未转交下层，C 没有排队。',
    'B 已向下转交，C 仍在队列吗？',
    '如果 B 已经转交，C 仍在发送前队列。',
    '若 B 已向下转交，需要核查更早的请求。C 是否仍排队？',
    'B 可能已交给下层，C 是否排队仍需复核。'
  ]) {
    const { turn } = await ask(text)
    assert.equal(turn.modelChecks?.length, 2)
    assert(!turn.modelChecks?.some((c) => c.mismatch))
    assert(!JSON.stringify(turn.modelChecks).includes('验证通过'))
  }
})

test('电源目标仅核对本轮可见的当前层和当代证据，不能将 D3 看作 D0', async () => {
  const { file, turn } = await ask('B 请求目标为 D0，C 请求目标为 D3。')
  const b = file.samples[1]!
  const ref = b.power!.ref
  const index = file.evidence.findIndex((e) => e.id === ref)
  file.evidence[index]!.op = 'powerDetails'
  b.power!.value.detailed = true
  const row = b.power!.value.layers.find((l) => l.current)!
  row.powerStateType = 'device'
  row.targetState = 4
  const visible = new Set([ref])
  turn.modelRefs = [ref]
  const checks = () => checkModelFacts(file, turn, visible)
  // 基础读取仅替换动作名称，不能冒充详查。
  assert.deepEqual(checks(), [])
  const e = { ...file.evidence[index]!, queryDetail: 'operation' as const }
  file.evidence[index] = e
  assert.deepEqual(checks(), [{ sample: 'B', ref, observation: '请求目标 D3', cited: true, mismatch: true }])
  assert.deepEqual(checkModelFacts(file, turn, new Set()), [])
  e.epoch--
  assert.deepEqual(checks(), [])
  e.epoch++
  row.targetState = 5
  assert.deepEqual(checks(), [])
})

test('访问操作和目标共用同一记录，核对正文声称的读写及零地址，不把冲突上下文当作定论', async () => {
  const { file, turn } = await ask('B 访问类型为写，B 访问了零地址。')
  const b = file.samples[1]!
  const ref = b.power!.ref
  delete b.power
  const ip = '0xfffff80210011000'
  b.open!.value.code = 0x7e
  b.open!.value.args = ['0xc0000005', ip, '0x11000', '0x11100']
  b.fault = {
    ref,
    value: {
      ip,
      mapping: 'unique',
      exceptionCode: '0xc0000005',
      exceptionRecord: 'match',
      exceptionAddress: ip,
      access: 'read',
      accessAddress: '0xfffff80210012000',
      targetClass: 'kernel',
      detailed: true,
      contextIP: 'match'
    }
  }
  const index = file.evidence.findIndex((e) => e.id === ref)
  file.evidence[index]!.op = 'faultDetails'
  const checks = () => checkModelFacts(file, turn, new Set([ref]))
  assert.equal(checks()[0]!.observation, '访问操作 · 读')
  file.evidence[index] = { ...file.evidence[index]!, queryDetail: 'operation' }
  assert.equal(checks().length, 1)
  assert.match(checks()[0]!.observation, /读.*内核地址/)
  assert.ok(checks()[0]!.mismatch)
  turn.modelNote = 'B 访问了零地址。'
  assert.ok(checks()[0]!.mismatch)
  turn.modelNote = 'B 的访问类型为写。'
  assert.ok(checks()[0]!.mismatch)
  turn.modelNote = 'B 访问操作为读，B 访问了内核地址。'
  assert.equal(checks()[0]!.mismatch, false)
  b.fault.value.contextIP = 'mismatch'
  assert.deepEqual(checks(), [])
})
