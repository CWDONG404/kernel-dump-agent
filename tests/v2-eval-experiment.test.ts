import assert from 'node:assert/strict'
import test from 'node:test'
import { limits } from '../src/main/v2/agent'
import { current, type Strategy } from '../src/shared/v2/case'
import { practice, simulatedGateway, type Simulate } from '../scripts/v2-harness'
import { options, register, schedule } from '../scripts/v2-eval/design'
import { experiment, runTrial, summarize } from '../scripts/v2-eval/experiment'
import { baseline, evidence } from '../scripts/v2-eval/observation'
import { choose, measure } from '../scripts/v2-eval/service'

const [counter] = register(options([]))
async function replay(policy: Simulate, strategy: Strategy = 'D3') {
  const { collector, journal, file } = await practice()
  const before = baseline(file)
  const service = await simulatedGateway(policy)
  try {
    const row = await runTrial(collector, service.model, counter!, strategy, 1)
    return { row, before, journal, file, turn: file.turns.at(-1)!, bodies: service.bodies }
  } finally {
    await service.close()
  }
}

test('CLI 只有显式授权、合成材料和纯 IPv4 回环可进入本机模式，解析不连接任何服务', () => {
  const args = ['--local-model', 'http://127.0.0.1:41901/v1', '--model', 'synthetic-1:4b', '--allow-synthetic']
  assert.equal(options([]).repeat, 1)
  assert.equal(options(args).local?.model, 'synthetic-1:4b')
  for (const bad of [
    args.slice(0, -1),
    args.slice(2),
    args.slice(0, 2),
    [...args, '--allow-synthetic'],
    [...args, '--manifest', 'x.json'],
    ['--manifest', 'x.json'],
    ['--repeat', '0'],
    ['--repeat', '11'],
    ['--repeat', '2', '--repeat', '3'],
    ['--pin', 'foo'],
    ['--native', '--native'],
    ['--public-cache', 'foo'],
    ['--model', '--native'],
    ['--unknown', 'true'],
    ...[
      'http://localhost:41901/v1',
      'http://127.0.0.1:0/v1',
      'http://127.0.0.1:65536/v1',
      'http://127.0.0.1:41901/v1/',
      'http://127.0.0.1:41901/v1?q=1',
      'http://example.invalid/v1',
      'http://a@127.0.0.1:41901/v1'
    ].map((url) => ['--local-model', url, ...args.slice(2)])
  ])
    assert.throws(() => options(bad))
})

test('先登记每个样本对和必要事实，按场景和轮次交错执行，同一试次没有固定先手', () => {
  assert.equal(register(options(['--native'])).length, 4)
  const cases = register(options(['--public-cache']))
  assert.deepEqual(
    cases.map((c) => c.scenario),
    ['counterexample', 'similar', 'partial', 'fault-target', 'power-target', 'pnp-state']
  )
  assert.deepEqual(
    cases.map((c) => c.pairs.length),
    [3, 3, 3, 1, 1, 1]
  )
  assert.deepEqual(
    cases.map((c) => c.required.map((n) => n.fact)),
    [
      ['queued', 'forwarded'],
      ['queued', 'queued'],
      ['queued', 'unknown'],
      ['image', 'zero'],
      ['D3', 'D0'],
      ['waiting', 'running']
    ]
  )
  const plan = schedule(cases, 2)
  assert.deepEqual(
    plan.slice(0, 4).map((row) => row.strategy),
    ['B+', 'D3', 'D3', 'B+']
  )
  for (const design of cases) {
    const sequence = plan.filter((r) => r.design === design).map((r) => r.strategy)
    assert.equal(sequence.length, 4)
    assert.deepEqual(sequence.slice(0, 2), sequence.slice(2).reverse())
  }
})

test('H7 三个分支的初始匿名事实一致，三对全部核对，未知令牌与费用保留 null', async () => {
  const result = await experiment(['--repeat', '2'])
  assert(result.ok)
  assert.equal(result.total, 12)
  assert.equal(result.passed, 12)
  assert.equal(result.samePaths, 6)
  assert.equal(result.summary.h7Blind, true)
  assert.deepEqual(result.summary.samePath, { hits: 6, total: 6, ratio: 1 })
  for (const row of result.rows) {
    assert.equal(row.calls, 2)
    assert.equal(row.actions, 2)
    assert.equal(row.contexts.length, row.calls)
    assert.equal(
      row.requestBytes,
      row.contexts.reduce((sum, c) => sum + c.bytes, 0)
    )
    assert.equal(row.contexts[0]!.limits.actions, limits.actions)
    assert.equal(row.contexts[1]!.limits.actions, limits.actions - 2)
    assert.deepEqual(row.start, ['unknown', 'unknown', 'similar'])
    assert.deepEqual(row.end, ['unknown', 'unknown', row.expected])
    assert.equal(row.cited.byPlanner, 2)
    assert.equal(row.cited.total, row.cited.verified)
    assert(row.presented && row.audited && row.correctStop && row.budget)
    assert.equal(row.inputTokens, null)
    assert.equal(row.outputTokens, null)
    assert.equal(row.cost, null)
    assert.deepEqual(row.trace, ['B.wait', 'C.wait'])
    if (row.scenario === 'partial') assert.equal(row.facts[1]!.coverage, 'partial')
  }
  for (const s of result.summary.byStrategy) {
    assert.equal(s.recovered.hits, 6)
    assert.deepEqual(s.regressed, { hits: 0, total: 12, ratio: 0 })
    assert.deepEqual(s.insufficientStop, { hits: 2, total: 2, ratio: 1 })
    assert(s.stability.every((t) => t.decisions && t.path && t.outcomes && t.inputs))
  }
  const repeat = await experiment(['--pin', result.pin])
  assert.equal(repeat.pin, result.pin)
  assert(repeat.summary.byStrategy.every((s) => s.stability.every((t) => t.path === null)))
  await assert.rejects(experiment(['--pin', '0'.repeat(64)]), /指纹不匹配/)
})

test('匿名预览拦截真实名称、路径、问题、版本和分支标签，JSON 不保存原文', async () => {
  const { row, bodies } = await replay(choose)
  assert.equal(row.contexts[0]!.bytes, Buffer.byteLength(bodies[0]!))
  assert.doesNotMatch(JSON.stringify(row), /AsterFlt|ntoskrnl|TRACE_PRIVATE|\.dmp|\.pdb|0xffff|26100|\.sys|提交.*计划/)
  for (const property of [
    { question: '文本' },
    { branch: 'similar' },
    { build: 26100 },
    { other: 'Sample.sys' },
    { name: 'TRACE_PRIVATE' },
    { path: 'D:/example' },
    { address: '0xffff1234' }
  ]) {
    const body = JSON.parse(bodies[0]!)
    body.messages[1].content = JSON.stringify({ ...JSON.parse(body.messages[1].content), ...property })
    assert.throws(() => measure(JSON.stringify(body), true), /越界/)
  }
  assert.throws(() => measure(bodies[0]!, false), /越界/)
})

test('过早交卷和模型没有引用新增记录分开计分，命中本地终判不表示规划成功', async () => {
  const { row: early } = await replay((packet) => ({ ...choose(packet), select: [] }))
  assert(!early.pass && !early.acquired && !early.correctStop)
  assert.equal(early.stopKind, 'premature')
  const { row } = await replay((packet) => ({ ...choose(packet), refs: [packet.samples[0]!.ref] }))
  assert(row.correct && row.acquired && row.allRefs && row.audited)
  assert(!row.pass && !row.citesRequired)
  assert.equal(row.cited.byPlanner, 0)
})

test('拒绝未来证据，空路径不作为双方一致，分母为零时报告 null', async () => {
  const deny: Simulate = (packet) => ({ ...choose(packet), refs: ['E999'] })
  const a = await replay(deny, 'B+'),
    b = await replay(deny)
  assert(!b.row.audited && !b.row.pass && !b.row.allRefs)
  assert.equal(b.row.stopKind, 'invalid')
  assert.deepEqual(summarize([a.row, b.row]).samePath, { hits: 0, total: 0, ratio: null })
})

test('获取事实后继续安排检查视为过晚停止，同批已排定的额外动作单列成本', async () => {
  const { row } = await replay((packet) => {
    const output = choose(packet)
    if (!output.select.length && packet.limits.actions === limits.actions - 2)
      output.select = [packet.choices.find((k) => k.actions[0]?.op === 'threads')!.id]
    return output
  })
  assert.equal(row.actions, 3)
  assert.equal(row.afterBoundary, 1)
  assert.equal(row.extraActions, 1)
  assert(row.correct && !row.pass && !row.correctStop)
  assert.equal(row.stopKind, 'late')
  const same = await replay((packet) => {
    const output = choose(packet)
    if (output.select.length) output.select.push(packet.choices.find((k) => k.actions[0]?.op === 'threads')!.id)
    return output
  })
  assert.equal(same.row.extraActions, 1)
  assert.equal(same.row.afterBoundary, 0)
  assert(same.row.pass)
})

test('不同批次执行同样的目标动作，原子路径相同，调用次数和批次路径不同', async () => {
  const a = await replay(choose, 'B+')
  const b = await replay((packet) => {
    const output = choose(packet)
    return { ...output, select: output.select.slice(0, 1) }
  })
  assert(a.row.pass && b.row.pass)
  assert.equal(a.row.calls, 2)
  assert.equal(b.row.calls, 3)
  const result = summarize([a.row, b.row])
  assert.equal(result.samePath.ratio, 1)
  assert.equal(result.sameBatches.ratio, 0)
  assert.equal(result.paired[0]!.deltaD3.calls, 1)
})

test('初查中已存在、原始记录变化、无关样本对退化和引用错位均不能靠正确的终判通过', async () => {
  const { row, journal, turn, file, before } = await replay(choose)
  assert(row.pass)
  const score = () => evidence(journal, turn, counter!, before)
  const ref = file.samples[1]!.waits!.ref
  const raw = journal.raw(ref)
  journal.pending.set(ref, raw + ' ')
  assert(!score().allRefs && !score().acquired)
  journal.pending.set(ref, raw)
  before.samples[1]!.wait = ref
  assert(!score().acquired)
  before.samples[1]!.wait = undefined
  const ab = current(file)!.pairs[0]!
  ab.kind = 'joint'
  assert(score().decisions[0]!.regressed && !score().correct)
  ab.kind = 'unknown'
  ab.refs.push(file.samples[2]!.waits!.ref)
  assert(!score().allRefs)
  ab.refs.pop()
  turn.refs = turn.refs.filter((id) => id !== ref)
  assert(!score().acquired)
})

test('单次输出超过上限必须失败，部分用量缺失不能掩盖已知超额，也不补算总量', async () => {
  const { row } = await replay((packet) => {
    const output = choose(packet)
    if (output.select.length) return output
    return new Response(
      JSON.stringify({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              tool_calls: [
                {
                  type: 'function',
                  function: { name: 'submit_plan', arguments: JSON.stringify(output) }
                }
              ]
            }
          }
        ],
        usage: { prompt_tokens: 25000, completion_tokens: 1100 }
      }),
      { headers: { 'Content-Type': 'application/json' } }
    )
  })
  assert.equal(row.inputTokens, null)
  assert.equal(row.outputTokens, null)
  assert.equal(row.billed[1]?.inputTokens, 25000)
  assert(!row.budget && !row.pass)
  assert.equal(row.stopKind, 'budget-overrun')
})
