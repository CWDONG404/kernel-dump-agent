import { isDeepStrictEqual } from 'node:util'
import { current, type CaseFile, type Pair, type Sample, type Turn } from '../../src/shared/v2/case'
import { activeSite, handoff } from '../../src/shared/v2/handoff'
import { accessModule, callbackModule, linkedThread, targetLabel } from '../../src/shared/v2/operation'
import type { NativeFault, NativePower } from '../../src/shared/v2/native'
import type { Journal } from '../../src/main/v2/journal'
import { sha } from '../eval-lab/schema'
import type { Design, Need } from './design'

const pairs = (file: CaseFile) => current(file)!.pairs
const pairId = (pair: Pair) => pair.left + pair.right
const kinds = (file: CaseFile) => pairs(file).map((p) => ({ pair: pairId(p), kind: p.kind }))
function exactPairs(rows: { pair: string }[], design: Design) {
  return (
    rows.length === design.pairs.length && design.pairs.every((p) => rows.filter((r) => r.pair === p.pair).length === 1)
  )
}
export function baseline(file: CaseFile) {
  const gap = file.samples[0]?.waits
  const knownGap =
    gap?.value.state === 'unknown' &&
    file.evidence.some(
      (e) => e.id === gap.ref && e.target === 'A' && e.op === 'wait' && e.source === 'replay' && e.coverage === 'absent'
    )
  return {
    pairs: kinds(file),
    count: file.evidence.length,
    knownGap,
    samples: file.samples.map((s) => ({
      sample: s.id,
      wait: s.waits?.ref,
      detailed: !!(s.power?.value.detailed || s.fault?.value.detailed),
      base: s.power?.ref ?? s.fault?.ref,
      code: s.open?.value.code,
      subtype: s.power?.value.subtype
    }))
  }
}

// 按原始响应核对结构化值。只记录预先约定的类别，不能使用解释文本或 E 编号出现次数代替证据。
function observe(sample: Sample, need: Need, raw: string) {
  const extra: Need['extra'] = []
  let fact: Need['fact'] | undefined
  const record = JSON.parse(raw)
  if (need.op === 'wait') {
    const live = handoff(sample)
    if (
      record.origin === 'replay' &&
      isDeepStrictEqual(record, sample.waits?.value) &&
      (live.status === 'linked' || live.status === 'unknown')
    )
      fact = live.wait?.state
  } else if (record.command?.detail === 'operation' && record.response?.ok && record.response.data?.detailed) {
    const op = need.op === 'faultDetails' ? 'fault' : 'power'
    if (record.command.op !== op || record.response.op !== op) return { fact, extra }
    if (op === 'fault') {
      const f = record.response.data as NativeFault
      if (isDeepStrictEqual(f, sample.fault?.value) && f.moduleId === 'm1' && f.mapping === 'unique') {
        if (f.targetClass === 'kernel' && accessModule(sample)?.id === 'm0') {
          fact = 'image'
          if (f.targetPage === 'unavailable') extra.push('target-page-unavailable')
        }
        if (f.targetClass === 'zero' && f.accessAddress && BigInt(f.accessAddress) === 0n) fact = 'zero'
      }
    } else {
      const p = record.response.data as NativePower
      const thread = linkedThread(sample)
      const matching = thread && thread.state === p.threadState && thread.waitReason === p.threadWaitReason
      const site = activeSite(sample)
      if (
        p.subtype === 3 &&
        site &&
        isDeepStrictEqual(
          p.layers.find((l) => l.current),
          site.layer
        )
      ) {
        const target = targetLabel(site.layer)
        if (target === 'D3' || target === 'D0') fact = target
        const callback = callbackModule(sample, site.layer)
        if (callback?.id === 'm0' && callback.id !== site.module.id) extra.push('callback-other-module')
        if (matching && thread.state === 5 && thread.waitReason === 7) extra.push('request-waiting')
      }
      if (p.subtype === 4 && matching && p.blockedThread === sample.power?.value.blockedThread) {
        if (thread.state === 5 && thread.waitReason === 7) fact = 'waiting'
        if (thread.state === 2) {
          fact = 'running'
          if (thread.waitReason === undefined) extra.push('running-has-no-wait-reason')
        }
      }
    }
  }
  return { fact, extra }
}

export function evidence(journal: Journal, turn: Turn, design: Design, before: ReturnType<typeof baseline>) {
  const file = journal.file
  const after = kinds(file)
  const actions = turn.steps.filter((s) => s.action)
  const rows = new Map(file.evidence.map((e) => [e.id, e]))
  function valid(id: string) {
    const row = rows.get(id)
    if (
      !row ||
      row.source === 'model' ||
      !/^E\d{3,}$/.test(id) ||
      !file.samples.some((s) => s.id === row.target && s.epoch === row.epoch)
    )
      return false
    try {
      const text = journal.raw(id)
      return Buffer.byteLength(text) === row.bytes && sha(text) === row.digest
    } catch {
      return false
    }
  }
  const decisions = design.pairs.map(({ pair, initial, acceptable }) => {
    const start = before.pairs.find((p) => p.pair === pair)?.kind
    const end = after.find((p) => p.pair === pair)?.kind
    const prior = !!start && acceptable.includes(start)
    const correct = !!end && acceptable.includes(end)
    return {
      pair,
      start,
      end,
      initial,
      acceptable,
      correct,
      prior,
      changed: start !== end,
      recovered: !prior && correct,
      regressed: prior && !correct
    }
  })
  const correct = exactPairs(after, design) && decisions.every((d) => d.correct)
  const initial =
    exactPairs(before.pairs, design) &&
    decisions.every((d) => d.start === d.initial) &&
    (design.focus === 'BC' ? before.knownGap && before.samples.length === 3 : before.samples.length === 2)
  const facts = design.required.map((need) => {
    const sample = file.samples.find((s) => s.id === need.sample)!
    const prior = before.samples.find((s) => s.sample === need.sample)!
    const ref =
      need.op === 'wait' ? sample.waits?.ref : need.op === 'powerDetails' ? sample.power?.ref : sample.fault?.ref
    const row = ref ? rows.get(ref) : undefined
    const step = actions.findIndex(
      (a) =>
        a.action?.sample === need.sample &&
        a.action.op === need.op &&
        !!ref &&
        a.refs.includes(ref) &&
        a.source === (need.op === 'wait' ? 'replay' : 'new')
    )
    const newRecord =
      !!row &&
      file.evidence.indexOf(row) >= before.count &&
      step >= 0 &&
      row.target === need.sample &&
      row.op === need.op &&
      row.epoch === sample.epoch &&
      row.coverage === need.coverage &&
      valid(row.id) &&
      (need.op === 'wait'
        ? !prior.wait && row.source === 'replay' && prior.subtype === 3
        : !prior.detailed &&
          row.source === 'dbgeng' &&
          !!prior.base &&
          row.replaces === prior.base &&
          (need.op === 'faultDetails'
            ? prior.code === 0x7e
            : prior.code === 0x9f && prior.subtype === (design.scenario === 'pnp-state' ? 4 : 3)))
    const observation = newRecord ? observe(sample, need, journal.raw(row.id)) : { fact: undefined, extra: [] }
    const cited =
      !!ref && turn.refs.includes(ref) && pairs(file).some((p) => pairId(p) === design.focus && p.refs.includes(ref))
    const present = newRecord && observation.fact === need.fact
    return {
      sample: need.sample,
      op: need.op,
      expected: need.fact,
      actual: observation.fact ?? null,
      ref: ref ?? null,
      step: step < 0 ? null : step + 1,
      coverage: row?.coverage ?? null,
      present,
      cited,
      plannerCited: !!ref && !!turn.modelRefs?.includes(ref),
      extra: present ? observation.extra : [],
      extraComplete: need.extra.every((x) => observation.extra.includes(x))
    }
  })
  const verdicts = Object.entries(design.verdicts).map(([id, expected]) => ({
    id,
    expected,
    actual: turn.hypotheses.find((h) => h.id === id)?.verdict ?? null
  }))
  const refs = [
    ...turn.refs,
    ...turn.steps.flatMap((s) => s.refs),
    ...pairs(file).flatMap((p) => p.refs),
    ...turn.hypotheses.flatMap((h) => [...h.support, ...h.against])
  ]
  const verified = refs.filter(valid).length
  const scoped = pairs(file).every(
    (p) =>
      p.refs.length &&
      p.refs.every((ref) => {
        const target = rows.get(ref)?.target
        return target === p.left || target === p.right
      })
  )
  // 产品假设以一个类型字母和一个或两个样本号命名。PBC 的依据不能来自 A。
  const hypothesesInScope = turn.hypotheses.every((h) => {
    const samples = h.id.slice(1)
    return (
      /^[ABC]{1,2}$/.test(samples) &&
      [...h.support, ...h.against].every((id) => samples.includes(rows.get(id)?.target ?? '?')) &&
      (h.verdict !== 'supported' || h.support.length > 0) &&
      (h.verdict !== 'challenged' || h.against.length > 0)
    )
  })
  const allRefs =
    rows.size === file.evidence.length &&
    scoped &&
    hypothesesInScope &&
    turn.refs.length > 0 &&
    refs.length === verified &&
    turn.steps.every((st) => st.source !== 'denied')
  const acquired = facts.every((f) => f.present && f.cited)
  const complete = acquired && facts.every((f) => f.extraComplete) && verdicts.every((v) => v.actual === v.expected)
  const reached = facts.every((f) => f.present) ? Math.max(...facts.map((f) => f.step!)) : null
  // 同一批次的额外操作是在取得目标事实之前已排定的，单独计开销，不算看到答案后还在追查。
  let n = 0,
    seen = false,
    afterBoundary = 0
  for (const step of turn.steps) {
    if (step.source === 'model' && reached !== null && n >= reached) seen = true
    if (step.action) {
      n++
      if (seen) afterBoundary++
    }
  }
  const gained = new Set(
    actions
      .flatMap((st) => st.refs)
      .filter((id) => {
        const row = rows.get(id)
        return (
          row &&
          file.evidence.indexOf(row) >= before.count &&
          ['partial', 'complete'].includes(row.coverage) &&
          valid(id)
        )
      })
  )
  return {
    initial,
    correct,
    acquired,
    allRefs,
    complete,
    decisions,
    facts,
    verdicts,
    cited: {
      verified,
      total: refs.length,
      required: facts.filter((f) => f.cited && f.present).length,
      byPlanner: facts.filter((f) => f.plannerCited && f.present).length,
      needed: facts.length
    },
    additional: facts.reduce((n, f) => n + f.extra.length, 0),
    newRecords: gained.size,
    afterBoundary: reached === null ? null : afterBoundary,
    extraActions: actions.length - facts.filter((f) => f.present).length
  }
}
