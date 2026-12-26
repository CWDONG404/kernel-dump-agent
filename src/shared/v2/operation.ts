import type { Sample } from './case'
import type { NativeFault, NativeModule, NativePower, NativePowerLayer } from './native'

const address = (value?: string) => value && /^0x[0-9a-f]{1,16}$/i.test(value) ? BigInt(value) : undefined
const same = (a?: string, b?: string) => !!address(a) && address(a) === address(b)
const av = (code?: string) => {
  const value = address(code)
  return value !== undefined && (value & 0xffffffffn) === 0xc0000005n
}

// 两个追加动作的参数只能来自既有现场。模型与 UI 均无法提供地址、线程或操作码。
export function canPowerDetails(s: Sample, p: NativePower | undefined = s.power?.value) {
  const open = s.open?.value
  if (!p || open?.code !== 0x9f || p.subtype !== Number(open.args[0])) return false
  const kernels = s.modules.filter(m => m.loaded && /^(ntoskrnl|ntkrnlmp|ntkrnlpa|ntkrpamp)\.exe$/i.test(m.name))
  return kernels.length === 1 && kernels[0]!.symbolState === 'matched' &&
    (p.subtype === 3 && same(open.args[3], p.irp) || p.subtype === 4 && same(open.args[2], p.blockedThread))
}

export function canFaultDetails(s: Sample, f: NativeFault | undefined = s.fault?.value) {
  const open = s.open?.value
  return !!open && [0x7e, 0x1000007e].includes(open.code) && !!f && f.exceptionRecord === 'match' &&
    f.contextIP !== 'mismatch' && same(f.ip, open.args[1]) && same(f.ip, f.exceptionAddress) &&
    av(open.args[0]) && av(f.exceptionCode) && !!f.access && address(f.accessAddress) !== undefined
}

// DbgEng 枚举的设备和系统电源状态从 1 开始，设备态 4 即 D3。未知值不渲染成有效目标。
export function targetLabel(layer: NativePowerLayer): string | undefined {
  const state = layer.targetState
  if (layer.major !== 0x16 || (layer.minor !== 2 && layer.minor !== 3) || !state || state < 1 || !Number.isInteger(state)) return
  if (layer.powerStateType === 'device' && state <= 4) return 'D' + (state - 1)
  if (layer.powerStateType === 'system' && state <= 6) return 'S' + (state - 1)
}

// 名称、同名共现和数值相近都不能替代地址范围及唯一映射复核。
export function mappedModule(s: Sample, value?: string, mapping?: NativeFault['mapping'], id?: string): NativeModule | undefined {
  const pointer = address(value)
  if (mapping !== 'unique' || !id || !pointer || !s.moduleRefs[id] || s.moduleCoverage !== 'complete') return
  const candidates = s.modules.filter(m => {
    const base = address(m.base), end = address(m.end)
    return m.loaded && !!base && !!end && base + BigInt(m.size) === end && pointer >= base && pointer < end
  })
  if (candidates.length === 1 && candidates[0]!.id === id) return candidates[0]
}

export function accessModule(s: Sample) {
  const f = s.fault?.value
  if (f?.detailed && canFaultDetails(s)) return mappedModule(s, f.accessAddress, f.targetMapping, f.targetModuleId)
}
export function callbackModule(s: Sample, layer: NativePowerLayer) {
  if (s.power?.value.detailed && !layer.reason)
    return mappedModule(s, layer.completionRoutine, layer.completionMapping, layer.completionModuleId)
}
export function threadLabel(state?: number, waitReason?: number) {
  if (state === undefined) return
  return state === 5 ? '等待态' + (waitReason === undefined ? '' : '，等待原因码 ' + waitReason) : '调度状态码 ' + state
}

/** 即使线程列表只覆盖一页，也必须引用该线程所在页。已失效的临时线程号不能跨实例补齐。 */
export function linkedThread(s: Sample) {
  const p = s.power?.value, open = s.open?.value
  if (!p || !s.power || open?.code !== 0x9f || p.subtype !== Number(open.args[0])) return
  if (p.subtype === 3 ? !same(p.irp, open.args[3]) : p.subtype !== 4 || !same(p.blockedThread, open.args[2])) return
  const pointer = p.subtype === 3 ? p.requestThread : p.blockedThread
  if (!address(pointer)) return
  const row = p.threadId ? s.threads?.value.threads.find(t => t.id === p.threadId && same(t.address, pointer)) : undefined
  const observed = p.detailed ? p.threadState : undefined
  const state = observed ?? row?.state
  if (state === undefined) return
  if (observed !== undefined && row?.state !== undefined && observed !== row.state) return
  const waitReason = state === 5 ? (p.detailed ? p.threadWaitReason : undefined) ?? row?.waitReason : undefined
  if (state === 5 && p.detailed && p.threadWaitReason !== undefined && row?.waitReason !== undefined && p.threadWaitReason !== row.waitReason) return
  const refs = [s.power.ref]
  if (row) {
    const ref = s.threadRefs?.[row.id] ?? s.threads?.ref
    if (ref) refs.push(ref)
  }
  return { state, waitReason, refs, role: p.subtype === 3 ? '请求关联线程' : 'PnP 持锁线程' }
}
