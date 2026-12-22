import assert from 'node:assert/strict'
import test from 'node:test'
import {
  MAX_BODY, previewLoop, runAgentLoop, type AgentScope, type Observation
} from '../src/main/agent-loop'
import { ReviewConsent } from '../src/main/consent'
import { createExample } from '../src/main/example'
import { checkGrounding } from '../src/main/report'
import { rehearseExample } from '../src/main/rehearsal'
import { shareableEvidence } from '../src/main/redaction'
import type { KimiAnalysis } from '../src/shared/contracts'
import { fixedSettings } from './fixtures'

const pool = createExample().evidence
const ids = ['ev-001', 'ev-004', 'ev-005', 'ev-006']
const ctx = { sessionId: 'test', key: 'temporary', settings: fixedSettings }
function approved() {
  const gate = new ReviewConsent()
  const view = gate.preview(ctx, 'test', pool, ids, 'loop')
  const approved = gate.consume(ctx, view.previewId)
  return { view, scope: approved.scope!, initialBody: approved.body }
}
const done = (refs = ['ev-001']) => ({
  action: 'finish', analysis: {
    summary: '电源转换有待核实。', hypotheses: [], contributingFactors: [], remediation: [], uncertainties: [],
    rootCause: { title: '待核实', explanation: '还需要对照其他输出。', confidence: 'low', evidenceIds: refs }
  } satisfies KimiAnalysis
})
const lookup = { action: 'trace_reference', reference: '[ADDR_003]' }
const read = (...evidenceIds: string[]) => ({ action: 'read_evidence', evidenceIds })
const signal = new AbortController().signal
const onRound = async () => {}
function actions(...steps: unknown[]) {
  let k = 0
  return runAgentLoop({ ...approved(), signal, onRound, decide: async () => ({ value: { decision: steps[k++] } }) })
}

test('多轮授权只保留脱敏快照，首轮正文与预览逐字节一致，后续只提交已读证据', async () => {
  const { view, scope, initialBody } = approved()
  assert.equal(view.maxRounds, 3)
  assert.deepEqual(view.initialIds, ['ev-001'])
  assert.doesNotMatch(JSON.stringify(scope), /ffffa104|resume-0x9f|ev-002|ev-003|ev-007|private symbols|temporary/)
  assert.equal('content' in scope.items[0]!, false)
  assert.equal(initialBody, JSON.stringify(view.request))
  assert.doesNotMatch(initialBody, /SampleBus|Pending|KeBugCheckEx|ev-007/)
  const seen: Observation[] = []
  const result = await runAgentLoop({ scope, initialBody, signal, onRound, decide: async (body, observation) => {
    if (observation.round === 1) assert.equal(body, initialBody)
    assert.ok(Buffer.byteLength(body) <= MAX_BODY)
    assert.doesNotMatch(body, /ffffa104|ev-007|ev-002|ev-003|private symbols|temporary/)
    seen.push(observation)
    const decision = [lookup, read('ev-004', 'ev-005'), done(['ev-006'])][observation.round - 1]
    return { value: { decision }, usage: { providerId: 'kimi-code', model: 'test', totalTokens: 9,
      completionTokens: observation.round === 1 ? 1 : undefined } }
  } })
  assert.deepEqual(seen.map(o => o.evidence.map(e => e.evidence_id)), [
    ['ev-001'], ['ev-001', 'ev-006'], ids
  ])
  assert.deepEqual(seen.map(o => o.finish_only), [false, false, true])
  assert.equal(result.trace.stop, 'exhausted')
  assert.equal(result.usage?.totalTokens, 27)
  assert.equal(result.usage?.completionTokens, undefined)
  assert.doesNotMatch(JSON.stringify(result.trace), /samplebus|ffffa104|summary|temporary|reasoning/i)
})

test('允许读完首条后主动结束，单条授权不会触发第二次调用', async () => {
  const early = await actions(done())
  assert.equal(early.trace.rounds.length, 1)
  assert.equal(early.trace.stop, 'finished')
  const scope = approved().scope
  scope.items = scope.items.slice(0, 1)
  const view = previewLoop(scope)
  const result = await runAgentLoop({ scope, signal, initialBody: JSON.stringify(view), onRound,
    decide: async (_, state) => {
      assert.equal(state.finish_only, true)
      assert.equal(state.limit, 1)
      return { value: { decision: done() } }
    } })
  assert.equal(result.trace.stop, 'exhausted')
})

test('没有命中的完整地址不会扩大搜索范围，下一轮必须结束', async () => {
  const missing = { action: 'trace_reference', reference: '[ADDR_002]' }
  const result = await actions(missing, done())
  assert.equal(result.trace.stop, 'no_match')
  assert.deepEqual(result.trace.rounds[1]?.addedIds, [])
  await assert.rejects(actions(missing, read('ev-004')), /只允许提交结论/)
})

test('越权编号、重复编号、未见地址和伪造动作不能产生下一次请求', async () => {
  for (const step of [read('ev-002'), read('ev-004','ev-004'), read('ev-001'),
    { action: 'trace_reference', reference: '[ADDR_999]' },
    { action: 'trace_reference', reference: 'ADDR_00' },
    { action: 'run_command', command: 'unsupported' },
    { ...read('ev-004'), arbitrary: true }]) {
    let requests = 0
    await assert.rejects(runAgentLoop({ ...approved(), signal, onRound, decide: async () => {
      requests++
      return { value: { decision: step } }
    } }))
    assert.equal(requests, 1)
  }
})

test('达到三轮预算后禁止额外工具调用，引用必须属于已读集合', async () => {
  await assert.rejects(actions(read('ev-004'), read('ev-005'), read('ev-006')), /只允许提交结论/)
  await assert.rejects(actions(done(['ev-006'])), /未读/)
  const bad = done()
  const candidate = { id: 'x', title: '猜想', rationale: '缺少证据', status: 'candidate',
    confidence: 'low', evidenceIds: ['ev-004'], updatedAt: '' }
  await assert.rejects(actions({ ...bad, analysis: { ...bad.analysis, hypotheses: [candidate] } }), /未读/)
  const ended = await actions(read('ev-004'), read('ev-005'), done(['ev-005']))
  assert.equal(ended.trace.stop, 'budget')
})

test('取消、预览被修改、设置改变或响应中断时，不重发请求', async () => {
  const controller = new AbortController()
  let count = 0
  const opts = { ...approved(), signal: controller.signal, onRound, decide: async () => {
    count++
    controller.abort()
    return { value: { decision: lookup } }
  } }
  await assert.rejects(runAgentLoop(opts), { name: 'AbortError' })
  assert.equal(count, 1)
  await assert.rejects(runAgentLoop({ ...opts, signal, initialBody: '{}' }), /预览已变化/)
  assert.equal(count, 1)
  const gate = new ReviewConsent()
  const view = gate.preview(ctx, 'model', pool, ids, 'loop')
  assert.throws(() => gate.consume({ ...ctx, key: 'different' }, view.previewId), /过期/)
  assert.throws(() => gate.consume(ctx, view.previewId))
  await assert.rejects(runAgentLoop({ ...opts, signal, decide: async () => { count++; throw new Error('HTTP 503') } }), /503/)
  assert.equal(count, 2)
})

test('未读证据的大小也在预览时检查，禁止把原始地址与私有数据放入新一轮', () => {
  const large: AgentScope = approved().scope
  large.items[1]!.redactedContent = '甲'.repeat(180_000)
  assert.throws(() => previewLoop(large), /512 KiB/)
  const gate = new ReviewConsent()
  const view = gate.preview(ctx, 'model', pool, ids, 'loop')
  const ticket = gate.consume(ctx, view.previewId)
  view.evidence[0]!.redactedContent = 'tampered'
  assert.doesNotMatch(JSON.stringify(ticket), /tampered|ffffa104|private symbols/)
})

test('离线演练走真实工具。勾选变化会改变轮数和可支持的结论', async () => {
  const full = await rehearseExample(ids)
  const partial = await rehearseExample(ids.slice(0, 3))
  const empty = await rehearseExample(['ev-007'])
  assert.equal(full.trace.rounds.length, 3)
  assert.match(full.analysis.rootCause.explanation, /ADDR_003/)
  assert.equal(partial.trace.rounds.length, 2)
  assert.doesNotMatch(JSON.stringify(partial), /ADDR_003|ev-006/)
  assert.equal(empty.trace.rounds.length, 1)
  await assert.rejects(rehearseExample(['ev-998']))
})

test('驱动名和地址代号必须有记录支持，且主要判断只能引用对应证据', () => {
  const analysis = done().analysis
  const items = shareableEvidence(pool)
  analysis.rootCause.title = 'samplebus.sys'
  assert.throws(() => checkGrounding(analysis, items), /驱动名/)
  analysis.rootCause.evidenceIds = ['ev-005']
  checkGrounding(analysis, items)
  analysis.rootCause.title = 'fake-samplebus.sys'
  assert.throws(() => checkGrounding(analysis, items), /驱动名/)
  analysis.rootCause.title = 'IRP [ADDR_003]'
  assert.throws(() => checkGrounding(analysis, items), /地址代号/)
  analysis.rootCause.evidenceIds = ['ev-006']
  checkGrounding(analysis, items)
})
