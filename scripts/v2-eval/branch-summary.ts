import assert from 'node:assert/strict'
import type { BranchTrial } from '../v2-eval-branch'
import { inputs, registered, type Mode } from './branch-design'

const modes: Mode[] = ['local', 'B+', 'D3']
const rate = <T>(rows: T[], test: (row: T) => boolean) => {
  const hits = rows.filter(test).length
  return { hits, total: rows.length, ratio: rows.length ? hits / rows.length : null }
}
const equal = <T>(rows: T[], key: (row: T) => unknown) => rows.length > 0 && new Set(rows.map(key)).size === 1
const total = (rows: BranchTrial[], key: 'inputTokens' | 'outputTokens') =>
  rows.every((r) => r[key] != null) ? rows.reduce((n, r) => n + r[key]!, 0) : null
const delta = (a: number | null, b: number | null) => (a === null || b === null ? null : a - b)

function selection(rows: BranchTrial[]) {
  const planner = rows.filter((r) => r.decision)
  const exposed = planner.filter((r) => r.decision?.eligible)
  return {
    contract: rate(rows, (r) => r.pass),
    anchorOnly: rate(planner, (r) => !!r.decision?.anchorOnly),
    sawAnchor: rate(planner, (r) => !!r.decision?.eligible),
    nextAfterA: rate(exposed, (r) => !!r.decision?.nextCorrect),
    nextCited: rate(exposed, (r) => !!r.nextCited),
    adaptive: rate(planner, (r) => !!r.decision?.adaptive),
    exact: rate(rows, (r) => r.exact),
    evidence: rate(rows, (r) => r.complete),
    localAssessment: rate(rows, (r) => r.correct),
    correctStop: rate(rows, (r) => r.correctStop),
    cited: rate(rows, (r) => r.allRefs && r.citesRequired)
  }
}

function aggregate(mode: Mode, rows: BranchTrial[]) {
  const requests = rows.flatMap((r) => r.requests)
  const groups = registered().map((d) => rows.filter((r) => r.input === d.input && r.swapped === d.swapped))
  const repeated = groups.filter((g) => g.length > 1)
  const sum = (key: 'calls' | 'actions' | 'bytes' | 'contextBytes' | 'elapsedMs') =>
    rows.reduce((n, r) => n + r[key], 0)
  return {
    mode,
    ...selection(rows),
    byInput: inputs.map((input) => ({ input, ...selection(rows.filter((r) => r.input === input)) })),
    audited: rate(rows, (r) => r.audited),
    withinKnownLimits: rate(rows, (r) => r.budget),
    tokenBudgetVerified: rate(
      rows.filter((r) => r.calls),
      (r) => r.tokenBudget === 'verified'
    ),
    inputTokens: total(rows, 'inputTokens'),
    outputTokens: total(rows, 'outputTokens'),
    cost: null,
    actions: sum('actions'),
    calls: sum('calls'),
    bytes: sum('bytes'),
    contextBytes: sum('contextBytes'),
    ms: sum('elapsedMs'),
    dispatched: rate(requests, (r) => r.dispatched),
    receipts: rate(requests, (r) => r.addressed),
    accepted: rate(requests, (r) => r.accepted),
    cache: {
      kept: rate(
        rows.filter((r) => r.cache.checked > 0),
        (r) => r.cache.kept
      ),
      freeRepeat: rate(
        rows.filter((r) => r.complete),
        (r) => r.cache.kept && r.cache.complete && !r.cache.actions && !r.cache.calls
      ),
      repairedByLocal: rate(
        rows.filter((r) => !r.complete),
        (r) => r.cache.complete
      ),
      additionalActions: rows.reduce((n, r) => n + r.cache.actions, 0)
    },
    stability: {
      nonemptyPath: rate(repeated, (g) => g.every((r) => r.actions > 0) && equal(g, (r) => r.pathDigest)),
      batches: rate(
        repeated.filter(() => mode !== 'local'),
        (g) => g.every((r) => r.actions > 0) && equal(g, (r) => r.batchDigest)
      ),
      sameResult: rate(repeated, (g) => equal(g, (r) => JSON.stringify([r.verdict, r.stopKind, r.pass])))
    }
  }
}

/** 只比较同一轮、同一问题授权、相同合成文件及同一首包事实。模型失败保留在各臂分母。 */
export function summarizeBranches(rows: BranchTrial[]) {
  assert(
    equal(rows, (r) => r.question),
    '没有试验记录或混用了问题原文授权'
  )
  const design = registered()
  const rounds = new Set(rows.map((r) => r.round))
  assert.equal(rows.length, rounds.size * design.length * modes.length, '分支试验组数不完整')
  const paired = []
  for (let round = 1; round <= rounds.size; round++)
    for (const d of design) {
      const group = rows.filter((r) => r.round === round && r.input === d.input && r.swapped === d.swapped)
      assert(group.length === modes.length && modes.every((m) => group.some((r) => r.mode === m)), '缺失或重复的配对')
      for (const r of group) assert.deepEqual(r.expected, d.expected, '预登记目标不符')
      const b = group.find((r) => r.mode === 'B+')!,
        a = group.find((r) => r.mode === 'D3')!
      const comparable = equal(group, (r) => JSON.stringify(r.files)) && !!b.facts[0] && a.facts[0] === b.facts[0]
      const eligible = comparable && b.audited && a.audited && a.budget && b.budget
      const outcome = !eligible ? 'invalid' : a.pass && b.pass ? 'both' : a.pass ? 'D3' : b.pass ? 'B+' : 'neither'
      const paths = eligible && b.actions > 0 && a.actions > 0
      paired.push({
        round,
        input: d.input,
        swapped: d.swapped,
        comparable,
        eligible,
        outcome,
        samePath: paths ? a.pathDigest === b.pathDigest : null,
        sameBatches: paths ? a.batchDigest === b.batchDigest : null,
        D3minusBplus: comparable
          ? {
              actions: a.actions - b.actions,
              calls: a.calls - b.calls,
              bytes: a.bytes - b.bytes,
              contextBytes: a.contextBytes - b.contextBytes,
              ms: a.elapsedMs - b.elapsedMs,
              inputTokens: delta(a.inputTokens, b.inputTokens),
              outputTokens: delta(a.outputTokens, b.outputTokens)
            }
          : null
      })
    }
  const initialBlind = ([false, true] as const).every((swapped) =>
    modes
      .filter((m) => m !== 'local')
      .every((m) => {
        const g = rows.filter((r) => r.swapped === swapped && r.mode === m)
        return g.every((r) => !!r.first) && equal(g, (r) => r.first)
      })
  )
  const eligible = paired.filter((p) => p.eligible)
  return {
    initialBlind,
    question: rows[0]!.question,
    size: {
      rounds: rounds.size,
      trials: rows.length,
      pairs: paired.length,
      branches: inputs.length,
      orderedGroups: design.length,
      distinctFiles: new Set(rows.flatMap((r) => r.files)).size,
      realIncidents: 0
    },
    byMode: modes.map((m) =>
      aggregate(
        m,
        rows.filter((r) => r.mode === m)
      )
    ),
    paired,
    comparison: {
      eligible: rate(paired, (p) => p.eligible),
      samePath: rate(
        paired.filter((p) => p.samePath !== null),
        (p) => !!p.samePath
      ),
      sameBatches: rate(
        paired.filter((p) => p.sameBatches !== null),
        (p) => !!p.sameBatches
      ),
      both: rate(eligible, (p) => p.outcome === 'both'),
      neither: rate(eligible, (p) => p.outcome === 'neither'),
      onlyBplus: rate(eligible, (p) => p.outcome === 'B+'),
      onlyD3: rate(eligible, (p) => p.outcome === 'D3')
    }
  }
}
