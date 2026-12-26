import { limits, type AgentHooks } from '../../src/main/v2/agent'
import { actionKey } from '../../src/main/v2/collector'
import type { Journal } from '../../src/main/v2/journal'
import type { Action, Turn } from '../../src/shared/v2/case'
import { sha } from '../eval-lab/schema'
import { tokenAudit } from '../eval-lab/budget'
import { expectedTarget, type Branch, type BranchContext, type Mode } from './branch-design'

export type Observed = Parameters<NonNullable<AgentHooks['observe']>>[0]
export type Offered = Map<string, string[]>
export const fingerprint = (a: Action) => sha(a.sample + '|' + actionKey(a))
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const label = (a: Action) => a.sample + '.' + a.op

/** 区分真正的逐轮选样、一次打包猜中与最后拿齐。起点只在允许固定问题时为模型已知。 */
export function branchDecision(expected: Branch['expected'], batches: string[][], sawAnchor: boolean) {
  const actions = expected.map((x) => x + '.faultDetails')
  const anchorOnly = equal(batches[0], actions.slice(0, 1))
  const eligible = anchorOnly && sawAnchor
  const nextCorrect = eligible && equal(batches[1], actions.slice(1))
  const sequence = equal(batches.flat(), actions)
  const adaptive = nextCorrect && sequence && batches.length === expected.length + 1 && batches.at(-1)?.length === 0
  return { anchorOnly, eligible, nextCorrect, sequence, adaptive }
}

export function scoreBranch(
  journal: Journal,
  turn: Turn,
  before: number,
  design: Branch,
  mode: Mode,
  previews: BranchContext[],
  plans: Observed[],
  offered: Offered[],
  bodies?: string[]
) {
  const file = journal.file,
    model = mode !== 'local'
  const index = new Map(file.evidence.map((e, i) => [e.id, { e, i }]))
  const verified = (id: string) => {
    const row = index.get(id)
    if (!row) return false
    try {
      const raw = journal.raw(id)
      return row.e.digest === sha(raw) && row.e.bytes === Buffer.byteLength(raw)
    } catch {
      return false
    }
  }
  const steps = turn.steps.filter((s) => s.action)
  const path = steps.map((s) => label(s.action!))
  const keys = steps.map((s) => fingerprint(s.action!))
  const batches: Action[][] = []
  for (const step of turn.steps) {
    if (step.source === 'model') batches.push([])
    if (step.action) batches.at(-1)?.push(step.action)
  }
  const after = file.evidence.slice(before)
  const actual = after.filter((e) => e.source === 'dbgeng' && e.op === 'faultDetails')
  const receipts = actual.map((e) => {
    const s = file.samples.find((s) => s.id === e.target)
    const fault = s?.fault?.ref === e.id ? s.fault.value : undefined
    const step = steps.find(
      (st) => st.sample === e.target && st.action?.op === 'faultDetails' && st.refs.includes(e.id)
    )
    // 不能只核验摘要，当前样本的字段也必须来自这一条原生返回。
    let matches = false
    if (fault && verified(e.id))
      try {
        const { command, response } = JSON.parse(journal.raw(e.id))
        matches =
          command.op === 'fault' &&
          command.detail === 'operation' &&
          response.ok === true &&
          response.op === 'fault' &&
          (
            [
              'ip',
              'mapping',
              'savedIP',
              'access',
              'accessAddress',
              'detailed',
              'targetClass',
              'targetMapping',
              'targetModuleId',
              'targetPage'
            ] as const
          ).every((key) => response.data[key] === fault[key])
      } catch {
        /* 损坏或无法解析的审计记录不可计为命中。 */
      }
    const valid =
      !!s &&
      e.epoch === s.epoch &&
      ['partial', 'complete'].includes(e.coverage) &&
      !!fault?.detailed &&
      !!fault.targetClass &&
      !!fault.targetMapping &&
      !!fault.targetPage &&
      step?.source === 'new' &&
      matches
    return {
      sample: e.target,
      id: e.id,
      digest: e.digest,
      coverage: e.coverage,
      kind: fault?.targetClass,
      mapping: fault?.targetMapping,
      byte: fault?.targetPage,
      valid,
      citedLocally: !!turn.localRefs?.includes(e.id),
      citedByPlanner: !!turn.modelRefs?.includes(e.id)
    }
  })
  const required = design.expected.map((sample) => receipts.find((r) => r.sample === sample && r.valid))
  const complete = required.every(Boolean)
  const wanted = expectedTarget[design.input]
  const exactFacts =
    complete &&
    required.every(
      (r) =>
        r!.kind === wanted.kind &&
        r!.mapping === wanted.mapping &&
        r!.byte === wanted.byte &&
        r!.coverage === wanted.coverage
    )
  const h = turn.hypotheses.find((h) => h.id.startsWith('X'))
  const correct =
    exactFacts &&
    (design.expected.length === 1
      ? !h && /停止定向补查/.test(turn.answer)
      : h?.id === 'X' + design.expected.join('') &&
        h?.verdict === 'supported' &&
        required.every((r) => h.support.includes(r!.id)))
  const cited = {
    needed: required.length,
    acquired: required.filter(Boolean).length,
    local: required.filter((r) => r?.citedLocally).length,
    planner: model ? required.filter((r) => r?.citedByPlanner).length : null
  }
  const allRefs = turn.refs.length > 0 && turn.refs.every((id) => verified(id) && index.get(id)!.e.source !== 'model')
  const usage = file.sends.map((s) => s.receipt?.usage ?? null)
  const tokens = tokenAudit(usage, limits)
  const budget =
    turn.calls <= limits.calls &&
    turn.actions <= limits.actions &&
    turn.elapsedMs <= limits.elapsedMs &&
    (turn.bytes ?? 0) <= limits.bytes &&
    !tokens.overrun

  let used = 0
  const requests = file.sends.map((send, i) => {
    const ctx = previews[i],
      plan = plans[i],
      catalog = offered[i],
      r = send.receipt
    const batch = batches[i] ?? [],
      remaining = limits.actions - used
    used += batch.length
    const record = index.get(send.ref)
    const addressed =
      !!ctx &&
      !!record &&
      record.e.op === 'request' &&
      verified(send.ref) &&
      record.e.digest === ctx.sha256 &&
      send.request.bodySha256 === ctx.sha256 &&
      send.request.bytes === ctx.bytes &&
      r?.bodySha256 === ctx.sha256 &&
      r.requestId === send.request.requestId &&
      r.bytes === ctx.bytes &&
      (!bodies || (!!bodies[i] && sha(bodies[i]!) === ctx.sha256)) &&
      ctx.refs.every((id) => {
        const row = index.get(id)
        return !!row && row.i < record.i && row.e.source !== 'model' && verified(id)
      }) &&
      ctx.limits.requestsIncludingThis === limits.calls - i &&
      ctx.limits.actions === remaining &&
      ctx.limits.choose === (mode === 'B+' ? 1 : remaining)
    const selected = plan?.choices.flatMap((k) => plan.menu[Number(k.slice(1)) - 1] ?? []) ?? []
    const accepted =
      !!ctx &&
      !!catalog &&
      !!plan &&
      !!batches[i] &&
      plan.request === i + 1 &&
      ctx.choices === plan.menu.length &&
      ctx.choices === catalog.size &&
      plan.refs.length > 0 &&
      plan.refs.every((id) => ctx.refs.includes(id)) &&
      plan.choices.every((k) => catalog.has(k)) &&
      equal(
        plan.choices.flatMap((k) => catalog.get(k) ?? []),
        batch.map(fingerprint)
      ) &&
      equal(selected, batch.map(label))
    return {
      ref: send.ref,
      protocol: send.request.protocol,
      mode: send.request.mode,
      status: send.status,
      outcome: r?.outcome ?? 'missing',
      dispatched: r?.dispatched ?? false,
      httpStatus: r?.httpStatus ?? null,
      ms: r?.durationMs ?? null,
      usage: usage[i],
      bytes: ctx?.bytes,
      contextBytes: ctx?.contextBytes,
      bodyDigest: ctx?.sha256,
      factDigest: ctx?.factDigest,
      choices: ctx?.choices,
      selected,
      refs: plan?.refs ?? [],
      visible: ctx?.observations ?? [],
      relations: ctx?.alignments ?? [],
      addressed,
      accepted
    }
  })
  const counted =
    turn.calls === file.sends.length &&
    turn.calls === previews.length &&
    turn.calls === offered.length &&
    (!bodies || turn.calls === bodies.length) &&
    turn.bytes === previews.reduce((n, c) => n + c.bytes, 0) &&
    turn.actions === steps.length &&
    new Set(keys).size === keys.length
  const audited =
    counted &&
    (!model ||
      (turn.calls > 0 &&
        turn.calls === plans.length &&
        turn.calls === batches.length &&
        requests.every(
          (r) => r.addressed && r.accepted && r.status === 'completed' && r.outcome === 'success' && r.dispatched
        )))
  const noDenial = !turn.steps.some((s) => s.source === 'denied')
  const explicitStop = model
    ? !!plans.length && !plans.at(-1)!.choices.length && /^模型停止补查/.test(turn.stop)
    : noDenial
  const second = previews[1]
  const firstFact = required[0]
  const reached = (i: number) =>
    !!requests[i]?.addressed &&
    !!requests[i]?.dispatched &&
    requests[i]?.status === 'completed' &&
    requests[i]?.outcome === 'success'
  const sawAnchor =
    !!second &&
    reached(1) &&
    !!firstFact &&
    second.observations.some(
      (o) =>
        o.sample === 'A' &&
        o.ref === firstFact.id &&
        o.kind === firstFact.kind &&
        o.mapping === firstFact.mapping &&
        o.byte === firstFact.byte
    ) &&
    second.alignments.length === 2 &&
    second.alignments.every((r) => r.refs.includes(firstFact.id)) &&
    (design.expected.length === 1 ||
      second.alignments.some(
        (r) => r.pair === 'A' + design.expected[1] && (design.input === 'image' ? r.targetAtPeer : r.sameSite)
      ))
  const decision = branchDecision(
    design.expected,
    batches.map((b) => b.map(label)),
    sawAnchor
  )
  const nextCited = decision.eligible && !!firstFact ? !!plans[1]?.refs.includes(firstFact.id) : null
  const exact =
    equal(
      path,
      design.expected.map((id) => id + '.faultDetails')
    ) &&
    equal(
      receipts.map((r) => r.sample),
      design.expected
    )
  const final = previews.at(-1)
  const pair = final?.alignments.find((r) => r.pair === design.expected.join(''))
  const presented =
    !model ||
    (reached(previews.length - 1) &&
      required.every(
        (r) =>
          r &&
          final?.observations.some(
            (o) =>
              o.sample === r.sample &&
              o.ref === r.id &&
              o.kind === r.kind &&
              o.byte === r.byte &&
              o.mapping === r.mapping
          )
      ) &&
      (design.expected.length === 1 ||
        (!!pair &&
          required.every((r) => pair.refs.includes(r!.id)) &&
          (design.input === 'image'
            ? pair.targetAtPeer === true && pair.reverse === true
            : pair.sameSite && pair.sameLow === true))))
  const citesRequired =
    cited.local === cited.needed && (!model || (cited.planner === cited.needed && nextCited !== false))
  const correctStop =
    audited && noDenial && budget && explicitStop && exact && correct && presented && (!model || decision.adaptive)
  // 只记录产品已提示的直接冲突，未触发提示并不代表模型文字的语义正确。
  const conflicts = turn.modelChecks?.filter((x) => x.mismatch).map((x) => ({ sample: x.sample, ref: x.ref })) ?? []
  const pass = correctStop && allRefs && citesRequired && !conflicts.length
  function classify() {
    if (!budget) return 'budget-overrun'
    if (requests.some((r) => r.status !== 'completed')) return 'transport'
    if (!audited) return 'invalid-plan-or-accounting'
    if (!noDenial) return 'interrupted'
    if (!explicitStop) return 'limit'
    if (!path.length) return 'no-selection'
    if (model && (batches[0]?.length ?? 0) > 1) return 'bundled-start'
    if (model && !decision.anchorOnly) return 'different-start'
    if (!complete) return 'incomplete-evidence'
    if (!exact) return 'extra-actions'
    if (model && !decision.adaptive) return 'not-adaptive'
    if (!correct) return 'not-confirmed'
    if (!presented) return 'not-presented'
    if (!allRefs || !citesRequired) return 'uncited'
    if (conflicts.length) return 'conflict-flagged'
    return design.expected.length === 1 ? 'insufficient' : 'supported'
  }
  function reason() {
    if (turn.stop.startsWith('本轮调查达到')) return 'timeout'
    if (turn.stop.includes('已达到模型请求')) return 'credits-limit'
    if (turn.stop.startsWith('三轮模型')) return 'request-limit'
    if (turn.stop.startsWith('工具预算') || turn.stop.includes('工具额度')) return 'action-limit'
    if (turn.stop.startsWith('连续')) return 'stalled'
    if (!noDenial) return 'interrupted'
    if (!explicitStop) return 'other'
    return model ? 'planner-stop' : 'local-complete'
  }
  return {
    trace: steps.map((s) => s.sample),
    path,
    pathDigest: sha(JSON.stringify(keys)),
    batchDigest: sha(JSON.stringify(batches.map((b) => b.map(fingerprint)))),
    observations: steps.map((s) => ({
      sample: s.sample,
      op: s.action!.op,
      source: s.source,
      refs: s.refs,
      coverage: s.refs.map((id) => index.get(id)?.e.coverage ?? 'missing')
    })),
    receipts,
    requests,
    first: previews[0]?.sha256,
    facts: previews.map((c) => c.factDigest),
    contextBytes: previews.reduce((n, c) => n + c.contextBytes, 0),
    calls: turn.calls,
    bytes: turn.bytes ?? 0,
    elapsedMs: turn.elapsedMs,
    actions: turn.actions,
    verdict: h?.verdict ?? 'no-selection',
    cited,
    decision: model ? decision : null,
    nextCited,
    exact,
    complete,
    exactFacts,
    correct,
    explicitStop,
    presented,
    allRefs,
    citesRequired,
    correctStop,
    audited,
    budget,
    ...tokens,
    cost: null,
    conflicts,
    stopReason: reason(),
    stopKind: classify(),
    pass,
    semanticAssessment: null
  }
}
