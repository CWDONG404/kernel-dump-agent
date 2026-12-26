import type { CaseFile, Evidence, Target } from '../../shared/v2/case'
import type { NativeModule } from '../../shared/v2/native'

/** 仅由 window.kda.raw(caseId, ref) 成功返回后填入。切换引用时旧正文不能沿用。 */
export type RawRecord = { caseId: string; ref: string; digest: string; text: string }
type Destination = {
  target: Target
  epoch: number
  query?: string
  module?: Pick<NativeModule, 'id' | 'name'>
  notice?: string
}

// 只认 Collector.record 写入的失败查询封套。仅投影视图所需的两个值，不从原文重建可执行动作。
function failedQuery(text: string) {
  if (text.length > 65536) return
  try {
    const { command: c, response: r } = JSON.parse(text)
    if (
      c?.op !== 'lookup' ||
      r?.op !== 'lookup' ||
      r.ok !== false ||
      Object.keys(c).some((k) => !['op', 'moduleId', 'kind', 'name', 'field'].includes(k)) ||
      typeof c.moduleId !== 'string' ||
      !/^m\d{1,6}$/.test(c.moduleId) ||
      typeof c.name !== 'string' ||
      !/^[A-Za-z_?$][A-Za-z0-9_?$@]{0,119}$/.test(c.name) ||
      !['field', 'type', 'symbol', 'export'].includes(c.kind)
    )
      return
    if (c.kind === 'field') {
      if (
        typeof c.field !== 'string' ||
        c.field.length > 120 ||
        !/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(c.field)
      )
        return
    } else if (c.field !== undefined) return
    return { id: String(c.moduleId), query: String(c.name) + (c.field ? '.' + c.field : '') }
  } catch {
    return
  }
}

/** 模块编号仅在原样本内解析。历史查询可以打开该样本的符号中心，但不能猜测当时的目标。 */
export function lookupDestination(file: CaseFile, e?: Evidence, raw?: RawRecord): Destination | undefined {
  if (
    !e ||
    file.replay ||
    e.source !== 'dbgeng' ||
    e.op !== 'lookup' ||
    e.coverage !== 'failed' ||
    !raw ||
    raw.caseId !== file.id ||
    raw.ref !== e.id ||
    raw.digest !== e.digest ||
    e.target === 'all' ||
    file.evidence.filter((item) => item.id === e.id).length !== 1 ||
    !file.evidence.includes(e)
  )
    return
  const samples = file.samples.filter((s) => s.id === e.target)
  const s = samples[0]
  if (!s || samples.length !== 1) return
  const request = failedQuery(raw.text)
  const base = { target: s.id, epoch: e.epoch, query: request?.query }
  if (s.epoch !== e.epoch || s.symbolSnapshot) return { ...base, notice: '符号环境已变更，请核对当前视图。' }
  if (request && e.instance) {
    const modules = s.modules.filter((m) => m.id === request.id)
    const m = modules[0]
    const refs = file.evidence.filter((row) => row.id === s.moduleRefs[request.id])
    const ref = refs[0]
    if (
      m?.loaded &&
      m.id === 'm' + m.index &&
      modules.length === 1 &&
      ref &&
      refs.length === 1 &&
      ref.target === s.id &&
      ref.epoch === e.epoch &&
      ref.instance === e.instance &&
      ref.source === 'dbgeng' &&
      ['complete', 'partial'].includes(ref.coverage) &&
      ['modules', 'module', 'reload', 'session-module', 'session-reload', 'symbol-refresh'].includes(
        ref.op
      ) &&
      file.evidence.indexOf(ref) < file.evidence.indexOf(e)
    )
      return { ...base, module: { id: m.id, name: m.name } }
  }
  return { ...base, notice: '无法核实当时的模块，请在本样本内查找。' }
}

const identity = (guid?: string, age?: number) =>
  guid || age !== undefined ? (guid || '?') + ' / ' + (age ?? '?') : undefined

/** 文件存在、候选标识与调试器实际加载是不同的证据。回放只描述快照。 */
export function pdbIdentity(m: NativeModule, replay: boolean, historical = false) {
  const expected = identity(m.pdbGuid, m.pdbAge)
  const candidate = identity(m.candidatePdbGuid, m.candidatePdbAge)
  const actual = identity(m.actualPdbGuid, m.actualPdbAge)
  const verified =
    m.symbolState === 'matched' &&
    !!m.pdbPath &&
    m.loaded &&
    !!m.pdbGuid &&
    /^[A-F0-9]{32}$/i.test(m.pdbGuid) &&
    m.pdbAge !== undefined &&
    Number.isInteger(m.pdbAge) &&
    m.pdbAge >= 0 &&
    expected === actual
  let loading = '未记录已加载 PDB'
  if (m.pdbPath) {
    if (m.symbolState === 'mismatch') loading = '已记录加载路径 · 身份冲突'
    else if (verified)
      loading = replay ? '合成快照记录为已匹配' : historical ? '上次加载时已匹配' : '已核实加载'
    else loading = '已记录加载路径 · 未核实匹配'
  }
  const notice =
    replay && m.symbolState === 'mismatch' && !candidate
      ? '快照未保留候选 GUID / Age，无法独立核对差异。'
      : m.candidatePdbPath && !candidate
        ? '尚未取得候选 GUID / Age。'
        : undefined
  return { expected, candidate, actual, notice, loading, verified }
}
