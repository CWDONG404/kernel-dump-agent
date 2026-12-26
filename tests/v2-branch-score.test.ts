import assert from 'node:assert/strict'
import test from 'node:test'
import type { BranchTrial } from '../scripts/v2-eval-branch'
import { registered, type BranchContext } from '../scripts/v2-eval/branch-design'
import { fingerprint, scoreBranch, type Observed } from '../scripts/v2-eval/branch-score'
import { summarizeBranches } from '../scripts/v2-eval/branch-summary'
import { sha } from '../scripts/eval-lab/schema'
import { addSample, Journal, newCase } from '../src/main/v2/journal'
import type { Action, SendRecord, Turn } from '../src/shared/v2/case'

// 只在内存中构造 A 已核实、无可区分对照的两轮账本。模型文本和路径不得被评分器带出。
function ledger() {
  const file = newCase('do-not-save')
  const journal = new Journal(file)
  const sample = addSample(file, {
    name: 'do-not-save',
    path: 'do-not-save',
    stamp: 'sample',
    bytes: 42,
    modified: 1,
    sha256: 'x'
  })
  const entry = { title: '', detail: '', source: 'dbgeng', op: 'fault', coverage: 'complete' } as const
  const initial = journal.add('A', entry, 'first')
  const action: Action = { sample: 'A', op: 'faultDetails' }
  const bodies = ['do-not-save first', 'do-not-save second']
  function dispatch(i: number) {
    const e = journal.add('all', { ...entry, source: 'model', op: 'request' }, bodies[i])
    const request: SendRecord['request'] = {
      bytes: e.bytes,
      bodySha256: e.digest,
      requestId: 'R' + i,
      configId: 'do-not-save',
      model: 'do-not-save',
      endpoint: 'do-not-save',
      protocol: 'chat',
      mode: 'tools',
      provider: 'compatible'
    }
    file.sends.push({
      request,
      ref: e.id,
      status: 'completed',
      sentAt: '',
      receipt: {
        ...request,
        startedAt: '',
        finishedAt: '',
        durationMs: 1,
        outcome: 'success',
        httpStatus: 200,
        dispatched: true,
        usage: { inputTokens: 200, outputTokens: 30, totalTokens: 230 }
      }
    })
  }
  dispatch(0)
  const data = {
    ip: '0x001',
    mapping: 'unique',
    detailed: true,
    targetClass: 'kernel',
    targetMapping: 'missing',
    targetPage: 'captured'
  } as const
  const detail = journal.add(
    'A',
    { ...entry, op: 'faultDetails' },
    { command: { op: 'fault', detail: 'operation' }, response: { ok: true, op: 'fault', data } }
  )
  sample.fault = { ref: detail.id, value: data }
  dispatch(1)
  const step = { title: 'do-not-save', purpose: '', outcome: '', ms: 1 }
  const refs = [detail.id]
  const turn: Turn = {
    id: '',
    at: '',
    goal: 'do-not-save',
    scope: 'all',
    method: 'model',
    strategy: 'D3',
    startVersion: 1,
    endVersion: 2,
    hypotheses: [],
    steps: [
      { ...step, sample: 'all', source: 'model', refs: [initial.id] },
      { ...step, sample: 'A', source: 'new', action, refs },
      { ...step, sample: 'all', source: 'model', refs }
    ],
    answer: '停止定向补查。do-not-save',
    modelNote: 'do-not-save',
    refs,
    localRefs: refs,
    modelRefs: refs,
    stop: '模型停止补查',
    calls: 2,
    actions: 1,
    elapsedMs: 20,
    bytes: bodies.reduce((n, b) => n + Buffer.byteLength(b), 0)
  }
  const previews: BranchContext[] = bodies.map((body, i) => ({
    sha256: sha(body),
    factDigest: sha('facts' + i),
    bytes: Buffer.byteLength(body),
    contextBytes: 10,
    refs: i ? refs : [initial.id],
    limits: { requestsIncludingThis: 3 - i, actions: 8 - i, choose: 8 - i },
    choices: i ? 0 : 1,
    observations: i ? [{ sample: 'A', ref: detail.id, kind: 'kernel', mapping: 'missing', byte: 'captured' }] : [],
    visible: [],
    omitted: [],
    alignments: i
      ? (['AB', 'AC'] as const).map((pair) => ({
          pair,
          refs,
          sameSite: false,
          sameLow: undefined,
          targetAtPeer: false,
          reverse: undefined
        }))
      : []
  }))
  const plans: Observed[] = [
    { request: 1, choices: ['K1'], refs: [initial.id], menu: [['A.faultDetails']] },
    { request: 2, choices: [], refs, menu: [] }
  ]
  const offered = [new Map([['K1', [fingerprint(action)]]]), new Map<string, string[]>()]
  const score = () => scoreBranch(journal, turn, 1, registered()[2]!, 'D3', previews, plans, offered, bodies)
  return { file, turn, journal, sample, detail, initial, previews, plans, offered, score }
}

test('两个请求都能查回原始字节，只将编号、计量、状态和指纹交给报告', () => {
  const { score } = ledger()
  const row = score()
  assert(row.pass && row.audited && row.presented && row.nextCited)
  assert.equal(row.stopKind, 'insufficient')
  assert.equal(row.stopReason, 'planner-stop')
  assert.equal(row.requests.length, 2)
  assert.equal(row.inputTokens, 400)
  assert.equal(row.outputTokens, 60)
  assert.equal(row.tokenBudget, 'verified')
  assert.equal(row.semanticAssessment, null)
  assert(!JSON.stringify(row).includes('do-not-save'))
})

test('陈旧证据、未采集的引用、摘要不一致及变更后的动作菜单均不能通过', () => {
  const stale = ledger()
  stale.sample.epoch++
  assert(!stale.score().complete)
  const early = ledger()
  early.previews[0]!.refs.push(early.detail.id)
  assert(!early.score().audited)
  const raw = ledger()
  raw.journal.pending.set(raw.detail.id, 'changed')
  assert(!raw.score().allRefs && !raw.score().complete)
  const alteredValue = ledger()
  alteredValue.sample.fault!.value.ip = '0x020'
  assert(!alteredValue.score().complete)
  const changedCoverage = ledger()
  changedCoverage.detail.coverage = 'partial'
  assert(!changedCoverage.score().exactFacts)
  const swapped = ledger()
  swapped.offered[0]!.set('K1', [fingerprint({ sample: 'C', op: 'faultDetails' })])
  assert(!swapped.score().audited)
  const altered = ledger()
  altered.file.sends[1]!.receipt!.bodySha256 = '0'.repeat(64)
  assert(!altered.score().pass && !altered.score().presented)
})

test('未送达、漏引、冲突和超量各自保留，缺少用量不允许反算', () => {
  const failed = ledger()
  failed.file.sends[1]!.status = 'failed'
  assert.equal(failed.score().stopKind, 'transport')
  assert(!failed.score().decision!.eligible)
  const missing = ledger()
  missing.turn.modelRefs = [missing.initial.id]
  assert.equal(missing.score().stopKind, 'uncited')
  const conflict = ledger()
  conflict.turn.modelChecks = [
    { sample: 'A', ref: conflict.detail.id, mismatch: true, cited: true, observation: 'do-not-save' }
  ]
  assert(!conflict.score().pass && !JSON.stringify(conflict.score()).includes('do-not-save'))
  assert.equal(conflict.score().stopKind, 'conflict-flagged')
  const usage = ledger()
  usage.file.sends[1]!.receipt!.usage.inputTokens = null
  assert.equal(usage.score().inputTokens, null)
  assert.equal(usage.score().tokenBudget, 'unverified')
  usage.file.sends[0]!.receipt!.usage.outputTokens = 1001
  assert.equal(usage.score().stopKind, 'budget-overrun')
  assert(!usage.score().pass)
})

function rowsFor(round: number): BranchTrial[] {
  const score = ledger().score()
  return registered().flatMap((d) =>
    (['local', 'B+', 'D3'] as const).map((mode) => ({
      ...structuredClone(score),
      ...d,
      round,
      mode,
      files: [d.input, 'peer1', 'peer2'],
      question: false,
      initialMs: 1,
      decision: mode === 'local' ? null : score.decision,
      cache: { checked: 1, kept: true, actions: 0, calls: 0, path: [], complete: true }
    }))
  )
}

test('三分支与两个顺序必须逐臂配对，授权模式和重复号不能混合或漏算', () => {
  const single = rowsFor(1)
  const summary = summarizeBranches(single)
  assert.equal(summary.size.pairs, 6)
  assert.equal(summary.size.distinctFiles, 5)
  assert.equal(summary.byMode[0]!.nextAfterA.ratio, null)
  assert.equal(summary.byMode[1]!.stability.nonemptyPath.total, 0)
  assert.throws(() => summarizeBranches([]))
  assert.throws(() => summarizeBranches(single.slice(1)))
  assert.throws(() => summarizeBranches([...single, ...single]))
  assert.throws(() => summarizeBranches([...single, ...rowsFor(3)]))
  single[0]!.question = true
  assert.throws(() => summarizeBranches(single))
})

test('拒绝因事后本机补齐、不同首包、两边同时无动作或缺失账目而虚增命中和一致率', () => {
  const rows = [...rowsFor(1), ...rowsFor(2)]
  const missed = rows[2]!
  missed.pass = false
  missed.complete = false
  missed.inputTokens = null
  missed.cache.actions = 2
  missed.pathDigest = 'different'
  rows[4]!.actions = rows[5]!.actions = 0
  rows[7]!.facts[0] = 'different'
  rows[8]!.first = 'different'
  rows[10]!.audited = false
  const result = summarizeBranches(rows)
  const d = result.byMode.find((r) => r.mode === 'D3')!
  assert(!result.initialBlind)
  assert.equal(result.comparison.eligible.hits, 10)
  assert.equal(result.comparison.samePath.total, 9)
  assert.equal(result.comparison.onlyBplus.hits, 1)
  assert.equal(d.contract.hits, 11)
  assert.equal(d.inputTokens, null)
  assert.equal(d.cache.repairedByLocal.hits, 1)
  assert.equal(result.paired[0]!.D3minusBplus!.inputTokens, null)
  assert.equal(result.paired[2]!.D3minusBplus, null)
  assert.equal(d.stability.nonemptyPath.hits, 4)
})
