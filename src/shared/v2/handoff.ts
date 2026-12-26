import type { HandoffBinding, Sample, Waiting } from './case'
import type { NativeModule, NativePowerLayer } from './native'
import { pdoCheck, targetLabel } from './operation'

interface RequestSite {
  module: NativeModule
  layer: NativePowerLayer
  binding: HandoffBinding
}
type Relation = 'same' | 'different' | 'unknown'
const equal = (a?: string, b?: string): Relation => !a || !b ? 'unknown' : a === b ? 'same' : 'different'
const address = (s?: string) => s && /^0x[0-9a-f]{1,16}$/i.test(s) ? BigInt(s) : undefined
const aligned = (a?: string, b?: string) => !!address(a) && address(a) === address(b)

// 设备和 IRP 层都必须能用 DriverStart 复核映像。附加设备不因此成为请求槽位。
function matchesDevice(s: Sample, layer: NativePowerLayer, module: NativeModule) {
  return !!s.moduleRefs[module.id] && !layer.reason && !!address(layer.device) &&
    aligned(layer.driverStart, module.base) && (!layer.module || layer.module.toLowerCase() === module.name.toLowerCase())
}
export function deviceModule(s: Sample, layer: NativePowerLayer) {
  if (!layer.moduleId || !s.power?.value.devices.includes(layer)) return
  const modules = s.modules.filter(m => m.loaded && m.id === layer.moduleId)
  const m = modules[0]
  if (modules.length === 1 && m && matchesDevice(s, layer, m)) return m
}

/** 只核实被当前 IRP 记录的电源槽。设备附加链、栈帧和同名加载项均不能代替这个绑定。 */
export function requestSites(s: Sample): RequestSite[] {
  const open = s.open?.value, p = s.power?.value
  if (open?.code !== 0x9f || Number(open.args[0]) !== 3 || p?.subtype !== 3 ||
    !p.irp || !aligned(open.args[3], p.irp)) return []
  const sites: RequestSite[] = []
  const loaded = new Map<string, NativeModule | undefined>()
  for (const m of s.modules) if (m.loaded) loaded.set(m.id, loaded.has(m.id) ? undefined : m)
  for (const layer of p.layers) {
    const { index, major, minor, device, moduleId } = layer
    const module = moduleId && loaded.get(moduleId)
    if (!module || !device || !matchesDevice(s, layer, module) ||
      !Number.isInteger(index) || index < 1 || p.stackCount !== undefined && index > p.stackCount ||
      p.currentLocation !== undefined && (index < p.currentLocation || layer.current !== (index === p.currentLocation)) ||
      p.layers.filter(row => row.index === index).length !== 1 ||
      major !== 0x16 || minor === undefined || !Number.isInteger(minor) || minor < 0 || minor > 3) continue
    sites.push({ module, layer, binding: { moduleId: module.id, slot: index, irp: p.irp, device, major, minor } })
  }
  return sites
}

/** 当前表单只能选模块。没有独立槽位选择或存在同名多实例时，拒绝作方向性标注。 */
export function bindHandoff(s: Sample, id: string): HandoffBinding {
  const module = s.modules.find(m => m.loaded && m.id === id)
  const name = module?.name.toLowerCase()
  if (!name || s.modules.filter(m => m.loaded && m.name.toLowerCase() === name).length !== 1 ||
    s.power?.value.layers.filter(l => l.moduleId === id || l.module?.toLowerCase() === name).length !== 1) {
    throw new Error('同名模块或多个请求栈层无法消歧。请仅保存原文，暂不标注交接方向。')
  }
  const site = requestSites(s).find(site => site.module.id === id)
  if (!site) throw new Error('无法核对本机 IRP、设备、操作类型或模块基址。请仅保存原文。')
  return site.binding
}

export type HandoffStatus = 'missing' | 'unknown' | 'unbound' | 'linked'
export interface Handoff {
  status: HandoffStatus
  wait?: Waiting
  binding?: HandoffBinding
}

/** 每次投影重新核对绑定。旧代的标注保留在证据历史，只有仍能对应同一槽位的记录才能参与判断。 */
export function handoff(s: Sample): Handoff {
  const wait = s.waits?.value
  if (!wait) return { status: 'missing' }
  if (wait.state === 'unknown') return { status: 'unknown', wait }
  const old = wait.binding
  if (!old || !wait.owner || !wait.phase?.trim()) return { status: 'unbound' }
  try {
    const fresh = bindHandoff(s, old.moduleId)
    const module = s.modules.find(m => m.id === old.moduleId)
    if (module?.name.toLowerCase() === wait.owner.toLowerCase() && fresh.slot === old.slot &&
      aligned(fresh.irp, old.irp) && aligned(fresh.device, old.device) && fresh.major === old.major && fresh.minor === old.minor) {
      return { status: 'linked', wait, binding: fresh }
    }
  } catch {
    // 无法定位的历史标注不能替代当前现场。调用方展示缺口，不改变原始记录。
  }
  return { status: 'unbound' }
}

export function activeSite(s: Sample) {
  const sites = requestSites(s).filter(r => r.layer.current)
  return sites.length === 1 && s.power?.value.layers.filter(l => l.current).length === 1 ? sites[0] : undefined
}

export function compareTargets(a: Sample, b: Sample, x = activeSite(a)?.layer, y = activeSite(b)?.layer): Relation {
  if (!x || !y || !a.power?.value.detailed || !b.power?.value.detailed) return 'unknown'
  return equal(targetLabel(x), targetLabel(y))
}

/** 旧版没有链终止标记。只允许复用其中对象、驱动和模块均一致的正向命中，不能推断完整遍历。 */
export function deviceCorroborated(s: Sample) {
  const p = s.power?.value, active = activeSite(s)?.layer
  if (!p || !active) return false
  if (p.pdoCheck !== undefined) return pdoCheck(s) === 'matched'
  return aligned(p.pdo, s.open?.value.args[1]) && p.devices.some(row =>
    !row.reason && row.current && aligned(active.device, row.device) && aligned(active.driver, row.driver) &&
    aligned(active.driverStart, row.driverStart) && active.moduleId === row.moduleId)
}

/** 只返回相等性。phase 是未授权外发的用户自由文本，不能返回原文或其摘要。 */
export function compareHandoff(a: Sample, b: Sample) {
  const x = handoff(a), y = handoff(b)
  const owner = equal(x.wait?.owner?.toLowerCase(), y.wait?.owner?.toLowerCase())
  const phase = equal(x.wait?.phase, y.wait?.phase)
  const left = requestSites(a).find(site => site.layer.index === x.binding?.slot)?.layer
  const right = requestSites(b).find(site => site.layer.index === y.binding?.slot)?.layer
  const target = compareTargets(a,b)
  const bound = left && right ? compareTargets(a,b,left,right) : 'unknown'
  const requested = !!a.power?.value.detailed || !!b.power?.value.detailed
  // 核对标注层自身和当前活动层。任一层目标不同，或者细查后目标仍不可读，都不能据此判反例。
  const operation: Relation = !x.binding || !y.binding ? 'unknown'
    : x.binding.major !== y.binding.major || x.binding.minor !== y.binding.minor ||
      target === 'different' || bound === 'different' ? 'different'
    : requested && (x.binding.minor === 2 || x.binding.minor === 3) && (bound !== 'same' || target !== 'same') ? 'unknown'
    : 'same'
  const comparable = x.status === 'linked' && y.status === 'linked' && deviceCorroborated(a) && deviceCorroborated(b) &&
    owner === 'same' && phase === 'same' && operation === 'same'
  return { owner, phase, operation, target, comparable, manual: a.waits?.value.origin === 'manual' || b.waits?.value.origin === 'manual' }
}
