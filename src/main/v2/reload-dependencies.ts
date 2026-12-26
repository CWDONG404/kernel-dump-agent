import type { Sample } from '../../shared/v2/case'
import { importantModules } from '../../shared/v2/symbols'

// 与重载后的字段重查保持同一窗口。单次强制重载只补少量前次匹配项，不遍历全部 PDB。
export const lookupWindow = 16
const dependencyLimit = 12

/** 只返回旧样本中的稳定模块编号，不携带路径、符号结果或线程号。 */
export function reloadDependencies(s: Sample) {
  const matched = new Set(s.modules.filter((m) => m.loaded && m.symbolState === 'matched').map((m) => m.id))
  const dependencies = new Map<string, 'scene' | 'support'>()
  function add(id?: string, required = false) {
    if (!id || !matched.has(id) || dependencies.has(id) || dependencies.size >= dependencyLimit) return
    dependencies.set(id, required ? 'scene' : 'support')
  }
  const power = s.power?.value
  const active = power?.layers.find((row) => row.current && !row.reason)
  const kernel = s.modules.find((m) => m.loaded && /^(ntoskrnl|ntkrnlmp|ntkrnlpa|ntkrpamp)\.exe$/i.test(m.name))
  // 已经用于解析电源请求或持锁线程的 nt，以及直接故障位置，必须在同一授权范围内恢复。
  if (power) add(kernel?.id, true)
  add(s.fault?.value.moduleId, true)
  add(active?.moduleId, true)
  add(active?.completionModuleId)
  add(s.fault?.value.targetModuleId)
  for (const { value } of s.lookups.slice(-lookupWindow).reverse()) {
    if (value.kind !== 'export') add(value.moduleId)
  }
  for (const id of importantModules(s)) add(id)
  return dependencies
}
