import type { CaseFile, Evidence, Sample } from './case'
import { detailRecorded } from './operation'

// Collector.putModules 仅由模块页、单模块复核和重载响应更新。lookup 只证明某次具名查询。
export const moduleRecordOps: readonly string[] = Object.freeze([
  'modules', 'module', 'reload', 'session-module', 'session-reload', 'symbol-refresh'
])

/** 相同编号出现多次时连同第一份一起排除，不能靠数组顺序消歧。 */
export function uniqueEvidence(file: CaseFile) {
  const rows = new Map<string, Evidence>()
  const duplicates = new Set<string>()
  for (const row of file.evidence) {
    if (!row.id || duplicates.has(row.id)) continue
    if (rows.has(row.id)) {
      rows.delete(row.id)
      duplicates.add(row.id)
    } else rows.set(row.id, row)
  }
  return rows
}

/** 重开进程会更换 instance，但模块清单仍按样本和符号代绑定。 */
export function currentObservations(file: CaseFile, s: Sample) {
  const rows = uniqueEvidence(file)
  const source = file.replay ? 'replay' : 'dbgeng'
  for (const [id, row] of rows) {
    if (row.target !== s.id || row.epoch !== s.epoch || row.source !== source ||
      (row.coverage !== 'complete' && row.coverage !== 'partial')) rows.delete(id)
  }
  return rows
}

/** 只在凭据失效时构造只读投影。保留仍可核实的基础现场，不改动历史及原始记录。 */
export function observationView(file: CaseFile, s: Sample, records = currentObservations(file, s)): Sample {
  let checked: Sample | undefined
  for (const [id, ref] of Object.entries(s.moduleRefs)) {
    if (moduleRecordOps.includes(records.get(ref)?.op ?? '')) continue
    checked ??= { ...s, moduleRefs: { ...s.moduleRefs } }
    delete checked.moduleRefs[id]
  }
  const { fault, power } = s
  if (fault?.value.detailed && !detailRecorded(s, 'fault', records.get(fault.ref))) {
    checked ??= { ...s }
    checked.fault = { ref: fault.ref, value: { ...fault.value, detailed: false,
      targetClass: undefined, targetMapping: undefined, targetModuleId: undefined, targetPage: undefined,
      inPageStatus: undefined, ioStatus: undefined, ioCategory: undefined } }
  }
  if (power?.value.detailed && !detailRecorded(s, 'power', records.get(power.ref))) {
    checked ??= { ...s }
    checked.power = { ref: power.ref, value: { ...power.value, detailed: false } }
  }
  return checked ?? s
}
