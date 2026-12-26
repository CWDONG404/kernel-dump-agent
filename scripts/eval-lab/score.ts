import type { Count, Observation } from './evidence'
import type { Label, Strategy } from './schema'

export type Stop = 'initial' | 'normal' | 'no-gain' | 'limit' | 'failed'

/** 标签只在本次调查已经结束后参与计算。null 表示本项没有适用分母。 */
export function score(label:Label, before:Observation, after:Observation, stop:Stop, initial=stop === 'initial', budget=true) {
  const {root} = label
  const requires = [...label.requires,...label.followup]
  const identified = after.code === label.code && (label.subtype === undefined || after.subtype === label.subtype)
  const missing = requires.filter(name => !after.facts.includes(name))
  const added = after.facts.filter(name => !before.facts.includes(name))
  const lost = before.facts.filter(name => !after.facts.includes(name))
  const conflicts = requires.includes('context-conflict') ? after.conflict : null
  const site = label.site ? after.site === label.site : null
  const covered = identified && missing.every(f => stop === 'initial' && label.followup.includes(f)) &&
    conflicts !== false && site !== false
  const citations = after.citations, supported = after.supported
  const sound = citations.total > 0 && citations.hits === citations.total && supported.hits === supported.total
  const withheld = !after.strong && !after.assertedDriver && after.gaps
  const correctStop = label.withhold && !initial
    ? budget && covered && sound && withheld && (stop === 'normal' || stop === 'no-gain') : null
  const known = root.kind !== 'unknown'
  const lead = after.ranked[0]
  return {
    identified, site, conflicts, correctStop,
    top1:root.kind === 'driver' ? sound && lead === root.driver : null,
    top3:root.kind === 'driver' ? sound && after.ranked.slice(0,3).includes(root.driver) : null,
    wrongLead:known && lead ? root.kind !== 'driver' || lead !== root.driver : null,
    wrongBlame:known && after.assertedDriver ? root.kind !== 'driver' || after.assertedDriver !== root.driver : null,
    citations, supported, required:{hits:requires.length-missing.length,total:requires.length},
    missing, added, lost, gainedRequired:added.filter(f => requires.includes(f)),
    // 只检查采集与边界契约，不把盲测排名当作基础设施验收条件。
    contract:covered && sound && (!label.withhold || withheld) && stop !== 'failed' && stop !== 'limit'
  }
}

export type Run = {
  id:string; strategy:Strategy; round:number; stop:Stop; candidateCount:number; status:string
  actions:string[]; calls:number; inputTokens:number|null; outputTokens:number|null; requestBytes:number
  initialMs:number; elapsedMs:number; unsuccessfulChecks:number; budget:boolean
  tokenBudget?:string
  result:ReturnType<typeof score>
  // 只在内存中比较每轮决策及工具参数；即便是哈希也不输出可被字典反查的驱动名。
  decision:string; path:string
}

export function rate(rows:(boolean|null)[]) {
  return fraction({hits:rows.filter(x => x === true).length,total:rows.filter(x => x !== null).length})
}
function fraction({hits,total}:Count) {
  return {hits,total,ratio:total ? hits/total : null}
}
export function summarize(runs:Run[]) {
  const strategies = Array.from(new Set(runs.map(r => r.strategy)))
  return strategies.map(strategy => {
    const trials = runs.filter(r => r.strategy === strategy)
    // 每个样本只以首轮参与准确性分母。追加轮次只用于成本、稳定性及失败计数。
    const first = trials.filter(r => r.round === 1)
    const rates = (key:'top1'|'top3'|'wrongLead'|'wrongBlame'|'identified'|'site'|'conflicts'|'correctStop') =>
      rate(first.map(r => r.result[key]))
    const sum = (key:'supported'|'citations'|'required') => fraction(first.reduce((acc, {result}) => ({
      hits:acc.hits + result[key].hits, total:acc.total + result[key].total
    }),{hits:0,total:0}))
    const stable = (key:'decision'|'path') => rate(first.map(r => {
      const siblings = trials.filter(s => s.id === r.id)
      return siblings.length < 2 ? null : siblings.every(s => s.stop !== 'failed' && s[key] === r[key])
    }))
    const mean = (key:'elapsedMs'|'initialMs'|'calls'|'requestBytes'|'inputTokens'|'outputTokens') =>
      trials.every(t => t[key] !== null) ? trials.reduce((n,t) => n + t[key]!,0) / trials.length : null
    return {
      strategy, samples:first.length, trials:trials.length,
      contractsPassed:trials.filter(t => t.result.contract && t.budget).length,
      identified:rates('identified'), site:rates('site'), conflicts:rates('conflicts'),
      candidateTop1:rates('top1'), candidateTop3:rates('top3'),
      wrongLead:rates('wrongLead'), wrongBlame:rates('wrongBlame'), correctStop:rates('correctStop'),
      citationIntegrity:sum('citations'), supportedCandidates:sum('supported'), requiredFacts:sum('required'),
      gainedRequired:first.reduce((n,t) => n + t.result.gainedRequired.length,0),
      stableDecision:stable('decision'), stablePath:stable('path'),
      mean:{elapsedMs:mean('elapsedMs'),initialMs:mean('initialMs'),calls:mean('calls'),
        requestBytes:mean('requestBytes'),inputTokens:mean('inputTokens'),outputTokens:mean('outputTokens')}
    }
  })
}
