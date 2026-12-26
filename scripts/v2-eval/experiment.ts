import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Investigator, limits, type AgentHooks } from '../../src/main/v2/agent'
import { actionKey, type Collector } from '../../src/main/v2/collector'
import { checkDirectories } from '../../src/main/v2/symbol-source/identity'
import type { ModelGateway } from '../../src/main/v2/models'
import type { Strategy } from '../../src/shared/v2/case'
import { fresh } from '../v2-harness'
import { sha } from '../eval-lab/schema'
import { materials, project, versions } from './material'
import { register, options, schedule, type Design } from './design'
import { baseline, evidence } from './observation'
import { service, measure, type Context } from './service'

const grant = {
  requests: limits.calls,
  bytes: limits.bytes,
  fields: { question: false, names: false, versions: false },
  pause: true
}
type Menu = Parameters<NonNullable<AgentHooks['observe']>>[0]
export async function runTrial(
  collector: Collector,
  gateway: ModelGateway,
  design: Design,
  strategy: Strategy,
  round: number
) {
  const { file, journal } = collector
  const before = baseline(file)
  const menu: Menu[] = [],
    contexts: Context[] = []
  const agent = new Investigator(collector, {
    model: gateway,
    consent: async (p) => {
      if (p.kind !== 'model') return false
      contexts.push(measure(p.payload, !!file.replay))
      return true
    },
    observe: (row) => menu.push(row)
  })
  const turn = await agent.ask({ method: 'model', scope: 'all', strategy, grant, goal: design.goal }, fresh())
  const score = evidence(journal, turn, design, before)
  const trace: string[] = [],
    keys: string[] = [],
    batches: string[][] = []
  for (const step of turn.steps) {
    if (step.source === 'model') batches.push([])
    if (!step.action) continue
    const action = step.action
    trace.push(action.sample + '.' + action.op)
    const key = sha(action.sample + '|' + actionKey(action))
    keys.push(key)
    batches.at(-1)?.push(key)
  }
  const receipt = file.sends.map((s) => s.receipt)
  function usage(key: 'inputTokens' | 'outputTokens') {
    return receipt.length && receipt.every((r) => r?.usage[key] != null)
      ? receipt.reduce((n, r) => n + r!.usage[key]!, 0)
      : null
  }
  const inputTokens = usage('inputTokens'),
    outputTokens = usage('outputTokens')
  const billed = receipt.map((r) => r?.usage ?? null)
  const knownInput = billed.reduce((sum, u) => sum + (u?.inputTokens ?? 0), 0)
  const knownOutput = billed.reduce((sum, u) => sum + (u?.outputTokens ?? 0), 0)
  const { calls, actions, elapsedMs: ms, bytes: requestBytes = 0 } = turn
  const budget =
    calls <= limits.calls &&
    actions <= limits.actions &&
    ms <= limits.elapsedMs &&
    requestBytes <= limits.bytes &&
    knownInput <= limits.inputTokens &&
    knownOutput <= limits.outputTokens &&
    billed.every((u) => (u?.outputTokens ?? 0) <= 1000)
  // 正文、预扣、确认次数和观察器必须一一对应。逐次核对规划器引用只来自当次已展示的上下文。
  let debited = 0
  const audited =
    calls > 0 &&
    calls === contexts.length &&
    calls === menu.length &&
    calls === file.sends.length &&
    calls === batches.length &&
    actions === keys.length &&
    actions === new Set(keys).size &&
    requestBytes === contexts.reduce((n, c) => n + c.bytes, 0) &&
    file.sends.every((send, i) => {
      const ctx = contexts[i]!,
        row = menu[i]!,
        receipt = send.receipt
      const previous = debited
      debited += batches[i]!.length
      const chosen = row.choices.flatMap((k) => row.menu[Number(k.slice(1)) - 1] ?? [])
      return (
        send.status === 'completed' &&
        receipt?.outcome === 'success' &&
        receipt.dispatched &&
        receipt.requestId === send.request.requestId &&
        ctx.sha256 === send.request.bodySha256 &&
        ctx.sha256 === receipt.bodySha256 &&
        ctx.sha256 === sha(journal.raw(send.ref)) &&
        ctx.bytes === send.request.bytes &&
        ctx.bytes === receipt.bytes &&
        ctx.choices === row.menu.length &&
        ctx.limits.actions === limits.actions - previous &&
        ctx.limits.requestsIncludingThis === limits.calls - i &&
        ctx.limits.choose === (strategy === 'B+' ? 1 : limits.actions - previous) &&
        row.request === i + 1 &&
        row.refs.length > 0 &&
        row.refs.every((r) => ctx.refs.includes(r)) &&
        JSON.stringify(chosen) === JSON.stringify(trace.slice(previous, debited))
      )
    })
  const explicit = !!menu.length && !menu.at(-1)!.choices.length && /^模型停止补查/.test(turn.stop)
  const presented = score.facts.every((f) =>
    contexts.at(-1)?.visible.some((v) => v?.sample === f.sample && v?.ref === f.ref && v?.fact === f.expected)
  )
  const correctStop =
    budget && audited && explicit && score.complete && score.correct && presented && score.afterBoundary === 0
  const stopKind = !budget
    ? 'budget-overrun'
    : !audited
      ? 'invalid'
      : !explicit
        ? 'limit'
        : !score.complete
          ? 'premature'
          : !presented
            ? 'not-presented'
            : score.afterBoundary
              ? 'late'
              : !score.correct
                ? 'wrong-decision'
                : design.stop
  const citesRequired = score.cited.byPlanner === score.cited.needed
  const pass = budget && score.initial && score.allRefs && correctStop && citesRequired
  return {
    round,
    scenario: design.scenario,
    strategy,
    start: score.decisions.map((d) => d.start),
    end: score.decisions.map((d) => d.end),
    expected: design.pairs.find((p) => p.pair === design.focus)!.acceptable[0],
    expectedStop: design.stop,
    ...score,
    pass,
    citesRequired,
    presented,
    correctStop,
    stopKind,
    stop: turn.stop,
    budget,
    audited,
    calls,
    actions,
    ms,
    requestBytes,
    contextBytes: contexts.reduce((n, c) => n + c.contextBytes, 0),
    inputTokens,
    outputTokens,
    billed,
    cost: null,
    menu,
    contexts,
    trace,
    pathDigest: sha(JSON.stringify(keys)),
    batchDigest: sha(JSON.stringify(batches.filter((b) => b.length)))
  }
}
export type Trial = Awaited<ReturnType<typeof runTrial>> & { initialMs?: number }

const rate = (hits: number, total: number) => ({ hits, total, ratio: total ? hits / total : null })
export function summarize(rows: Trial[]) {
  const scenarios = Array.from(new Set(rows.map((r) => r.scenario)))
  const paired = rows
    .filter((r) => r.strategy === 'B+')
    .map((b) => {
      const matches = rows.filter((r) => r.scenario === b.scenario && r.round === b.round && r.strategy === 'D3')
      assert.equal(matches.length, 1)
      const d = matches[0]!
      const comparable =
        !!b.contexts.length && b.initial && d.initial && b.contexts[0]!.factDigest === d.contexts[0]?.factDigest
      const path = comparable && b.audited && d.audited && b.actions > 0 && d.actions > 0
      return {
        scenario: b.scenario,
        round: b.round,
        comparable,
        samePath: path ? b.pathDigest === d.pathDigest : null,
        sameBatches: path ? b.batchDigest === d.batchDigest : null,
        result: !comparable ? 'invalid' : b.pass === d.pass ? (b.pass ? 'both' : 'neither') : b.pass ? 'B+' : 'D3',
        deltaD3: {
          actions: d.actions - b.actions,
          calls: d.calls - b.calls,
          bytes: d.requestBytes - b.requestBytes,
          context: d.contextBytes - b.contextBytes
        }
      }
    })
  assert.equal(paired.length * 2, rows.length)
  const paths = paired.filter((p) => p.samePath !== null)
  const byStrategy = (['B+', 'D3'] as const).map((strategy) => {
    const subset = rows.filter((r) => r.strategy === strategy)
    const insufficient = subset.filter((r) => r.expectedStop === 'insufficient')
    const pairs = subset.flatMap((r) => r.decisions)
    const stability = scenarios.map((scenario) => {
      const runs = subset.filter((r) => r.scenario === scenario)
      const same = (pick: (row: Trial) => unknown) =>
        runs.length < 2 ? null : new Set(runs.map((r) => JSON.stringify(pick(r)))).size === 1
      return {
        scenario,
        repeats: runs.length,
        decisions: same((r) => r.end),
        path: same((r) => r.pathDigest),
        inputs: same((r) => r.contexts.map((c) => c.sha256)),
        outcomes: same((r) => [r.pass, r.end, r.stopKind, r.facts.map((f) => [f.actual, f.extra]), r.cited])
      }
    })
    const total = (fn: (r: Trial) => number) => subset.reduce((sum, r) => sum + fn(r), 0)
    const ratio = (predicate: (r: Trial) => boolean) => rate(subset.filter(predicate).length, subset.length)
    return {
      strategy,
      pass: ratio((r) => r.pass),
      acquired: ratio((r) => r.acquired),
      correct: ratio((r) => r.correct),
      correctStop: ratio((r) => r.correctStop),
      insufficientStop: rate(insufficient.filter((r) => r.correctStop).length, insufficient.length),
      recovered: rate(pairs.filter((p) => p.recovered).length, pairs.filter((p) => !p.prior).length),
      regressed: rate(pairs.filter((p) => p.regressed).length, pairs.filter((p) => p.prior).length),
      traceable: rate(
        total((r) => r.cited.verified),
        total((r) => r.cited.total)
      ),
      plannerCites: rate(
        total((r) => r.cited.byPlanner),
        total((r) => r.cited.needed)
      ),
      additional: total((r) => r.additional),
      actions: total((r) => r.actions),
      extraActions: total((r) => r.extraActions),
      calls: total((r) => r.calls),
      elapsedMs: total((r) => r.ms),
      bytes: total((r) => r.requestBytes),
      contextBytes: total((r) => r.contextBytes),
      inputTokens: subset.every((r) => r.inputTokens !== null) ? total((r) => r.inputTokens!) : null,
      outputTokens: subset.every((r) => r.outputTokens !== null) ? total((r) => r.outputTokens!) : null,
      cost: null,
      stability
    }
  })
  const blinded = rows.filter((r) => ['counterexample', 'similar', 'partial'].includes(r.scenario))
  const h7Blind =
    blinded.every((r) => !!r.contexts.length) && new Set(blinded.map((r) => r.contexts[0]?.factDigest)).size === 1
  return {
    paired,
    byStrategy,
    h7Blind,
    samePath: rate(paths.filter((p) => p.samePath).length, paths.length),
    sameBatches: rate(paths.filter((p) => p.sameBatches).length, paths.length)
  }
}

export async function experiment(args: string[]) {
  const opts = options(args)
  const cases = register(opts)
  const tmp = join(project, '.tmp')
  await checkDirectories(tmp, true)
  const root = await mkdtemp(join(tmp, 'v2-pair-'))
  try {
    const dataset = await materials(root, opts.native, opts.publicCache)
    const build = await versions(opts.native)
    const pin = sha(JSON.stringify([build, dataset.fingerprint, cases, opts.local ?? null, limits, grant]))
    if (opts.pin && opts.pin !== pin) throw new Error('实验指纹不匹配。未启动 DbgEng 或探测模型。')
    const gateway = await service(root, opts.local)
    try {
      const { capabilities } = await gateway.model.getSettings()
      assert(capabilities)
      const { testedAt: _, ...probe } = capabilities
      const rows: Trial[] = []
      for (const { round, design, strategy } of schedule(cases, opts.repeat)) {
        const start = Date.now()
        const trial = await dataset.open(design.scenario)
        const initialMs = Date.now() - start
        try {
          rows.push({ ...(await runTrial(trial.collector, gateway.model, design, strategy, round)), initialMs })
        } finally {
          await trial.close()
        }
      }
      assert.deepEqual(await versions(opts.native), build, '评测期间代码或引擎改变，结果已丢弃')
      const summary = summarize(rows)
      const reproducible = summary.byStrategy.every((s) =>
        s.stability.every((t) => t.repeats === 1 || (t.decisions && t.path && t.outcomes && t.inputs))
      )
      return {
        schema: 2,
        mode: opts.local ? 'local model · synthetic' : 'simulated service · synthetic',
        model: opts.local?.model ?? 'test-double',
        probe,
        pin,
        build,
        limits,
        grant,
        repeat: opts.repeat,
        design: cases,
        material: dataset.fingerprint,
        samePaths: summary.samePath.hits,
        passed: rows.filter((r) => r.pass).length,
        total: rows.length,
        ok:
          rows.every((r) => r.pass) &&
          summary.h7Blind &&
          summary.paired.every((p) => p.comparable) &&
          (opts.local !== undefined || reproducible),
        summary,
        rows,
        scope: '仅使用合成材料。终判来自本地规则，引用检查不判断语义。替身验证流程，不衡量模型能力或真实根因命中率。'
      }
    } finally {
      await gateway.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 8 })
  }
}
