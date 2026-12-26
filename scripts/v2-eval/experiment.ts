import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Investigator, limits, type AgentHooks } from '../../src/main/v2/agent'
import { actionKey, type Collector } from '../../src/main/v2/collector'
import { menuFor } from '../../src/main/v2/planning'
import { checkDirectories } from '../../src/main/v2/symbol-source/identity'
import type { ModelGateway } from '../../src/main/v2/models'
import type { Action, Strategy, Turn } from '../../src/shared/v2/case'
import { fresh } from '../v2-harness'
import { sha } from '../eval-lab/schema'
import { tokenAudit } from '../eval-lab/budget'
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
const fingerprintAction = (a: Action) => sha(a.sample + '|' + actionKey(a))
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
  const offered: Map<string, string[]>[] = []
  let active: Turn | undefined
  const agent = new Investigator(collector, {
    model: gateway,
    update: (turn) => {
      active = turn
    },
    consent: async (p) => {
      if (p.kind !== 'model' || !active) return false
      contexts.push(measure(p.payload, !!file.replay))
      // 模型尚未选择时冻结每一候选项展开后的实际参数，仅在内存中核对。
      const choices = menuFor(file, active, limits.actions - active.actions, grant.fields.question)
      offered.push(new Map(choices.map((c) => [c.id, c.items.map((i) => fingerprintAction(i.action))])))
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
    const key = fingerprintAction(action)
    keys.push(key)
    batches.at(-1)?.push(key)
  }
  const billed = file.sends.map((s) => s.receipt?.usage ?? null)
  const { inputTokens, outputTokens, tokenBudget, overrun } = tokenAudit(billed, limits)
  const { calls, actions, elapsedMs: ms, bytes: requestBytes = 0 } = turn
  const budget =
    calls <= limits.calls &&
    actions <= limits.actions &&
    ms <= limits.elapsedMs &&
    requestBytes <= limits.bytes &&
    !overrun
  // 正文、预扣、确认次数和观察器必须一一对应。逐次核对规划器引用只来自当次已展示的上下文。
  let debited = 0
  const audited =
    calls > 0 &&
    calls === contexts.length &&
    calls === offered.length &&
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
      const expected = row.choices.flatMap((k) => offered[i]!.get(k) ?? [])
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
        ctx.choices === offered[i]!.size &&
        JSON.stringify(expected) === JSON.stringify(batches[i]) &&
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
  const citesRequired = score.cited.byPlanner === score.cited.needed
  const stopTiming =
    budget && audited && explicit && score.complete && score.correct && presented && score.afterBoundary === 0
  const correctStop = stopTiming && score.allRefs && citesRequired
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
                : !score.allRefs
                  ? 'untraceable'
                  : !citesRequired
                    ? 'uncited'
                    : design.stop
  const pass = score.initial && correctStop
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
    contractPassed: pass,
    // 没有独立人工语义评分。即使模型把事实说反，选项、引用与本机终判仍可能全部通过。
    semanticAssessment: null,
    citesRequired,
    presented,
    stopTiming,
    correctStop,
    stopKind,
    stop: turn.stop,
    budget,
    tokenBudget,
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
const family = (scenario: Design['scenario']) =>
  ['counterexample', 'similar', 'partial'].includes(scenario) ? 'H7' : scenario
export function summarize(rows: Trial[]) {
  const scenarios = Array.from(new Set(rows.map((r) => r.scenario)))
  const families = Array.from(new Set(scenarios.map(family)))
  const identities = new Set(rows.map((r) => [r.round, r.scenario, r.strategy].join('|')))
  assert.equal(identities.size, rows.length, '同一场景、策略和轮次只能计入一次')
  const paired = rows
    .filter((r) => r.strategy === 'B+')
    .map((b) => {
      const matches = rows.filter((r) => r.scenario === b.scenario && r.round === b.round && r.strategy === 'D3')
      assert.equal(matches.length, 1)
      const d = matches[0]!
      const comparable =
        !!b.contexts.length && b.initial && d.initial && b.contexts[0]!.factDigest === d.contexts[0]?.factDigest
      const eligible = comparable && b.audited && d.audited && b.budget && d.budget
      const path = eligible && b.actions > 0 && d.actions > 0
      return {
        scenario: b.scenario,
        round: b.round,
        comparable,
        eligible,
        samePath: path ? b.pathDigest === d.pathDigest : null,
        sameBatches: path ? b.batchDigest === d.batchDigest : null,
        result: !eligible ? 'invalid' : b.pass === d.pass ? (b.pass ? 'both' : 'neither') : b.pass ? 'B+' : 'D3',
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
    const first = subset.filter((r) => r.round === 1)
    const firstFamilies = families.filter((id) => first.some((r) => family(r.scenario) === id))
    const firstInsufficient = first.filter((r) => r.expectedStop === 'insufficient')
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
      firstRound: {
        contract: rate(first.filter((r) => r.pass).length, first.length),
        allVariants: rate(
          firstFamilies.filter((id) => first.filter((r) => family(r.scenario) === id).every((r) => r.pass)).length,
          firstFamilies.length
        ),
        insufficientStop: rate(firstInsufficient.filter((r) => r.correctStop).length, firstInsufficient.length)
      },
      tokenBudgetVerified: rate(
        subset.filter((r) => r.tokenBudget === 'verified').length,
        subset.filter((r) => r.calls > 0).length
      ),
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
  // 策略之间的菜单不同。策略内部的三个 H7 分支则连菜单、系统说明和参数都必须一致。
  const h7RequestBlind = (['B+', 'D3'] as const).every((strategy) => {
    const group = blinded.filter((r) => r.strategy === strategy)
    return (
      new Set(group.map((r) => r.scenario)).size === 3 &&
      group.every((r) => !!r.contexts[0]) &&
      new Set(group.map((r) => r.contexts[0]?.sha256)).size === 1
    )
  })
  return {
    sampleSize: {
      trials: rows.length,
      pairedTrials: paired.length,
      scenarios: scenarios.length,
      designFamilies: families.length,
      realIncidents: 0
    },
    paired,
    byStrategy,
    h7Blind,
    h7RequestBlind,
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
          summary.h7RequestBlind &&
          summary.paired.every((p) => p.comparable) &&
          (opts.local !== undefined || reproducible),
        summary,
        rows,
        scope: opts.local
          ? '本机推理服务仅接收合成材料。终判来自本地规则，引用检查不判断语义，不代表真实根因命中率。'
          : '仅使用合成材料。终判来自本地规则，引用检查不判断语义。替身验证流程，不衡量模型能力或真实根因命中率。'
      }
    } finally {
      await gateway.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 8 })
  }
}
