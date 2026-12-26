import { current, stopCode, type Candidate, type Evidence, type Turn } from '../../src/shared/v2/case'
import { activeSite, requestSites } from '../../src/shared/v2/handoff'
import { callbackModule, powerThreadVerified } from '../../src/shared/v2/operation'
import type { NativeThread } from '../../src/shared/v2/native'
import { isDeepStrictEqual } from 'node:util'
import type { Journal } from '../../src/main/v2/journal'
import { receipt } from '../../src/main/v2/vault'
import type { Fact } from './schema'

export type Count = { hits:number; total:number }
export type Observation = {
  code?:string; subtype?:number; facts:Fact[]; gaps:boolean; conflict:boolean
  site?:string; ranked:string[]; strong:boolean; citations:Count; supported:Count
  // 只供显式的责任判定使用。现有 CaseFile 仅提供候选角色，不从自然语言猜测责任判定。
  assertedDriver?:string
}
const key = (name:string) => name.toLowerCase().split(/[\\/]/).at(-1)!
const address = (a?:string,b?:string) => !!a && !!b && BigInt(a)!==0n && BigInt(a)===BigInt(b)

/** 每次试验只允许一份样本。引用定位、候选支持与因果验证是三项不同的工作。 */
export function observe(journal:Journal, turn?:Turn):Observation {
  const {file} = journal
  const s = file.samples[0]
  const finding = current(file)?.findings.find(f => f.target === s?.id)
  if (!s || !finding || file.samples.length !== 1 || file.replay) throw new Error('需要独立的原生样本。')
  const trusted = new Map<string,Evidence>()
  const threadPages = new Map<string,NativeThread[]>()
  const seen = new Set<string>()
  for (const e of file.evidence) {
    if (seen.has(e.id)) {
      trusted.delete(e.id)
      continue
    }
    seen.add(e.id)
    // 重载符号后 Collector 保留的是同一份原件指纹。只允许其当前索引指向的文件凭据跨代。
    const sameFileHash=e.op==='hash'&&e.id===s.actions.hash&&e.epoch<=s.epoch
    if (!/^E\d{3,}$/.test(e.id) || (!sameFileHash&&e.epoch !== s.epoch) || e.target !== s.id ||
        (e.op === 'hash' ? e.source !== 'file' : e.source !== 'dbgeng')) continue
    try {
      const raw = journal.raw(e.id)
      const check = receipt(raw)
      if (check.bytes !== e.bytes || check.digest !== e.digest) continue
      if (e.coverage === 'complete' || e.coverage === 'partial') {
        const item = JSON.parse(raw)
        if (e.op === 'hash') {
          if (!s.file.sha256 || item.sha256 !== s.file.sha256 || item.bytes !== s.file.bytes) continue
        } else {
          const detail = e.op === 'faultDetails' || e.op === 'powerDetails'
          const op = detail ? e.op.slice(0,-'Details'.length) :
            e.op === 'module' ? 'modules' : e.op === 'exception' ? 'stack' : e.op === 'reopen' ? 'open' : e.op
          if (item.command?.op !== op || item.response?.op !== op || item.response?.ok !== true ||
              item.response.complete !== (e.coverage === 'complete')) continue
          if (e.op==='threads' && Array.isArray(item.response.data?.threads)) threadPages.set(e.id,item.response.data.threads)
          if (detail) {
            const previous = trusted.get(e.replaces ?? '')
            if (item.command.detail !== 'operation' || item.response.data?.detailed !== true ||
                !previous || ![op,e.op].includes(previous.op) ||
                !['complete','partial'].includes(previous.coverage)) continue
            const measure = op === 'fault' ? s.fault : s.power
            if (measure?.ref === e.id) {
              const data = { ...item.response.data }
              const live = { ...measure.value }
              // 调试实例重开后，临时线程编号可被重新绑定，核对的是原始对象地址和观测值。
              if (op === 'power') {
                delete data.threadId
                Reflect.deleteProperty(live,'threadId')
              }
              if (!isDeepStrictEqual(data,JSON.parse(JSON.stringify(live)))) continue
            }
          }
        }
      }
      trusted.set(e.id,e)
    } catch { /* 引用原文缺失或损坏，保留在分母。 */ }
  }
  const valid = (id?:string, ...ops:string[]) => {
    const e = id ? trusted.get(id) : undefined
    return !!e && (!ops.length || ops.includes(e.op)) && (e.coverage === 'complete' || e.coverage === 'partial')
  }
  const refs = new Set([
    ...finding.refs, ...finding.candidates.flatMap(c => c.refs),
    ...(turn?.refs ?? []), ...(turn?.steps.flatMap(st => st.refs) ?? []),
    ...(turn?.hypotheses.flatMap(h => [...h.support, ...h.against]) ?? [])
  ])
  const citations = {hits:[...refs].filter(r => trusted.has(r)).length, total:refs.size}
  const facts = new Set<Fact>()
  const opened = valid(s.open?.ref,'open','reopen') ? s.open?.value : undefined
  const sub = opened?.code === 0x9f ? Number(opened.args[0]) : undefined
  if (opened) facts.add('open')
  if (valid(s.actions.hash,'hash')) facts.add('hash')
  const measured = (id:string) => valid(s.moduleRefs[id],'modules','module','reload')
  if (opened && s.moduleCoverage === 'complete' && s.moduleCount === s.modules.length &&
      s.moduleCount === opened.loaded + opened.unloaded && s.modules.every(m => measured(m.id))) facts.add('modules')
  if (s.modules.some(m => m.loaded && measured(m.id) && m.symbolState === 'matched')) facts.add('matched-pdb')
  const f = valid(s.fault?.ref,'fault','faultDetails') ? s.fault?.value : undefined
  const conflict = f?.contextIP === 'mismatch' || f?.exceptionRecord === 'mismatch'
  const mapped = (ip:string,id?:string) => {
    if (!id || !measured(id)) return false
    const value = BigInt(ip)
    const rows = s.modules.filter(m => m.loaded && value >= BigInt(m.base) && value < BigInt(m.end))
    return rows.length === 1 && rows[0]?.id === id
  }
  if (f) {
    facts.add('fault')
    if (f.mapping === 'unique' && mapped(f.ip,f.moduleId)) facts.add('unique-ip')
    if (f.mapping === 'missing') facts.add('unmapped-ip')
    if (conflict) facts.add('context-conflict')
    if (f.contextIP === 'match' && f.exceptionRecord === 'match') facts.add('context-match')
  }
  const p = valid(s.power?.ref,'power','powerDetails') ? s.power?.value : undefined
  const sites = p ? requestSites(s) : []
  if (p && sub === p.subtype) {
    if (sub === 3 && address(p.irp,opened?.args[3])) facts.add('power-irp')
    if (sub === 4 && address(p.blockedThread,opened?.args[2])) facts.add('power-holder')
    if (p.triageVerified) facts.add('triage')
    const active = activeSite(s)
    if (facts.has('power-irp') && active && measured(active.module.id)) facts.add('active-layer')
  }
  const stacks = s.stacks.filter(st => valid(st.ref,'stack','exception') && st.value.frames.length)
  for (const st of stacks) {
    const id = st.value.threadId
    facts.add(id === 'current' ? 'current-stack' : id === 'exception' ? 'exception-stack' : 'other-stack')
  }
  const t = s.threads?.value
  if (t && valid(s.threads?.ref,'threads') && t.scope !== 'unavailable' && t.threads.length &&
      t.threads.every(x => valid(s.threadRefs?.[x.id],'threads'))) {
    facts.add('thread-list')
    if (facts.has('power-holder') && p) {
      const matches=t.threads.filter(x=>address(x.address,p.blockedThread))
      const row=matches.length===1?matches[0]:undefined
      const page=row && threadPages.get(s.threadRefs?.[row.id]??'')
      if(row && page?.some(raw=>raw.id===row.id.replace(/^g\d+:/,'') && raw.current===row.current &&
        address(raw.address,row.address))) {
        facts.add('parameter-thread-match')
        const verified=powerThreadVerified(s,p)
        if(verified && p.threadObject==='verified' && row.id===p.threadId)facts.add('holder-thread')
        if(!verified && row.current && !p.threadId && p.threadState===undefined && p.threadWaitReason===undefined &&
            (p.threadObject==='not_checked'||p.threadObject==='unavailable'))facts.add('parameter-thread-only')
      }
    }
    if (t.scope === 'process_list' && t.nextOffset === null && t.total === t.threads.length &&
        t.threads.every(x => trusted.get(s.threadRefs![x.id]!)?.coverage === 'complete')) facts.add('all-threads')
  }
  if (s.lookups.some(x => valid(x.ref,'lookup') && x.value.kind === 'field' && x.value.offset !== undefined)) facts.add('field')

  const supports = (c:Candidate) => {
    const m = s.modules.find(m => m.id === c.moduleId && m.loaded)
    if (!m || key(m.name) !== key(c.name) || !c.refs.every(id => valid(id)) ||
        !c.refs.includes(s.moduleRefs[m.id]!) || !measured(m.id)) return false
    const fault = facts.has('unique-ip') && f?.moduleId === m.id && c.refs.includes(s.fault!.ref)
    const linked = facts.has('power-irp') && !!p && c.refs.includes(s.power!.ref)
    const irp = linked && sites.some(site => site.module.id === m.id)
    const callback = linked && sites.some(site => measured(site.module.id) && callbackModule(s,site.layer)?.id===m.id)
    const device = linked && p?.devices.some(l => l.moduleId === m.id)
    const frame = stacks.some(st => c.refs.includes(st.ref) && st.value.frames.some(r =>
      r.mapping === 'unique' && r.moduleId === m.id && mapped(r.ip,m.id)))
    switch (c.role) {
      case 'site': return fault && !conflict
      case 'request': return irp
      case 'observer': return fault || irp || device || frame || callback
      case 'participant': return device || frame || callback
      case 'possibleVictim': return fault && conflict
    }
  }
  const anchored = finding.candidates.filter(supports)
  const supported = {hits:anchored.length,total:finding.candidates.length}
  // 保留原顺序。首名依据失效时，不把第二名悄悄提升为正确的 Top-1。
  const ranked = [...new Set(finding.candidates.filter(c => c.role !== 'observer' && c.role !== 'possibleVictim')
    .map(c => key(c.name)).filter(name => name.endsWith('.sys')))]
  const site = anchored.find(c => c.role === 'site')
  return {
    code: opened ? stopCode(opened.code) : undefined, subtype:sub, facts:[...facts].sort(),
    gaps:finding.gaps.length > 0, conflict:finding.level === 'conflict',
    site:site ? key(site.name) : undefined, ranked,
    strong:finding.candidates.some(c => (c.role === 'site' || c.role === 'request') &&
      (c.level === 'direct' || c.level === 'linked')),
    citations, supported
  }
}
