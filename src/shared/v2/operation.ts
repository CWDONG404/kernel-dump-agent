import type { Action, Evidence, Sample } from './case'
import type { NativeFault, NativeModule, NativePower, NativePowerLayer } from './native'

export function actionKey(a:Action){
  // 首轮自动取栈省略 current，工具页显式传 current，两次观察必须归入同一个槽位。
  const thread=a.op==='stack'&&a.threadId==='current'?undefined:a.threadId
  return [a.op,a.moduleId,thread,a.kind,a.name,a.field,a.offset??0].join('|')
}

/** 重开会话会撤销含临时线程号的动作缓存。只有无实参标记的旧版基础动作才需要双索引作证。 */
export function detailRecorded(s: Sample, op: 'fault' | 'power', row?: Evidence) {
  const current = s[op]
  if (!current?.value.detailed || !row || row.id !== current.ref || row.target !== s.id ||
    row.epoch !== s.epoch || !['dbgeng', 'replay'].includes(row.source) ||
    !['complete', 'partial'].includes(row.coverage)) return false
  const detail = op === 'fault' ? 'faultDetails' : 'powerDetails'
  if (row.queryDetail !== undefined) return row.queryDetail === 'operation' && (row.op === op || row.op === detail)
  if (row.op === detail) return true
  return row.op === op && s.actions[actionKey({ sample: s.id, op })] === row.id &&
    s.actions[actionKey({ sample: s.id, op: detail })] === row.id
}

export const moduleKey=(name:string)=>name.toLowerCase().split(/[\\/]/).at(-1)??''

const address = (value?: string) => value && /^0x[0-9a-f]{1,16}$/i.test(value) ? BigInt(value) : undefined
const same = (a?: string, b?: string) => !!address(a) && address(a) === address(b)
const av = (code?: string) => {
  const value = address(code)
  return value === 0xc0000005n || value === 0xffffffffc0000005n
}
const inPage = (code?: string) => {
  const value = address(code)
  return value === 0xc0000006n || value === 0xffffffffc0000006n
}
export function isInPage(s: Sample) {
  const open = s.open?.value
  return !!open && [0x7e, 0x1000007e].includes(open.code) && inPage(open.args[0])
}

/** 地址交集是一条可追溯事实。它既不验证线程对象，也不绑定某段栈的职责。 */
export function powerThreadAddressMatch(s: Sample) {
  const open = s.open?.value, p = s.power?.value
  if (!open || !s.open || !p || !s.power || !s.threads || open.code !== 0x9f ||
    p.subtype !== 4 || Number(open.args[0]) !== 4 || !same(p.blockedThread, open.args[2])) return
  const rows = s.threads.value.threads.filter(row => same(row.address, p.blockedThread))
  const row = rows[0]
  if (rows.length !== 1 || !row || p.threadId && p.threadId !== row.id) return
  const ref = s.threadRefs?.[row.id] ?? s.threads.ref
  return {row, refs: [s.open.ref, s.power.ref, ref]}
}

/** 当前 CPU 可能恰好与停止参数同址。仅有地址或当前线程编号不足以验证 ETHREAD。 */
export function powerThreadVerified(s: Sample, p: NativePower | undefined = s.power?.value): boolean {
  const open = s.open?.value
  if (!p || open?.code !== 0x9f || p.subtype !== Number(open.args[0])) return false
  if (p.subtype === 3 ? !same(p.irp, open.args[3]) : p.subtype !== 4 || !same(p.blockedThread, open.args[2])) return false
  const pointer = p.subtype === 3 ? p.requestThread : p.blockedThread
  if (!address(pointer) || p.threadObject && p.threadObject !== 'verified') return false
  const rows = s.threads?.value.threads ?? []
  if (p.threadId && rows.some(t => (t.id === p.threadId) !== same(t.address, pointer))) return false
  // 重开会话会撤销临时 ID，但不会抹掉原来的类型核验。旧协议必须有独立的类型证据。
  if (p.threadObject === 'verified' || p.detailed && p.threadState !== undefined) return true
  return rows.some(t => t.id === p.threadId && same(t.address, pointer) &&
    (!t.current || t.pid !== undefined || t.tid !== undefined || t.state !== undefined))
}

/** 活动请求槽与 PDO 链独立解析。旧记录未注明是否遍历到末端，不能由数组长度反推。 */
export function pdoCheck(s: Sample, p: NativePower | undefined = s.power?.value): NonNullable<NativePower['pdoCheck']> {
  const open = s.open?.value
  if (!p?.pdoCheck || p.pdoCheck === 'unknown' || open?.code !== 0x9f || Number(open.args[0]) !== 3 ||
    p.subtype !== 3 || !same(open.args[3], p.irp) || address(p.pdo) === undefined || address(p.pdo) !== address(open.args[1]))
    return 'unknown'
  const active = p.layers.filter(l => l.current)
  const x = active[0]
  if (active.length !== 1 || !x || x.index !== p.currentLocation || x.major !== 0x16 || x.minor === undefined ||
    x.minor > 3 || x.reason || !x.moduleId || !address(x.device) || !address(x.driver) || !address(x.driverStart)) return 'unknown'
  const visited = new Set<bigint>()
  for (const [index, row] of p.devices.entries()) {
    const device = address(row.device)
    if (row.index !== index || !index && !same(p.pdo, row.device)) return 'unknown'
    if (row.reason || !device || visited.has(device) || !row.moduleId || !address(row.driver) || !address(row.driverStart))
      return p.pdoCheck === 'incomplete' ? 'incomplete' : 'unknown'
    visited.add(device)
    if (same(x.device, row.device)) {
      if (!row.current || !same(x.driver, row.driver) || !same(x.driverStart, row.driverStart) ||
        x.moduleId !== row.moduleId) return 'unknown'
      // 命中后更高层仍可能缺页，不能据此将整次操作视为完整。
      return p.pdoCheck === 'matched' ? 'matched' : 'unknown'
    }
    if (row.current) return 'unknown'
  }
  if (p.pdoCheck === 'incomplete') return 'incomplete'
  return p.pdoCheck === 'not_seen' && visited.size ? 'not_seen' : 'unknown'
}

/** 不能放宽通用 same() 的非零要求。只有异常、上下文和执行目标都一致时，零才是事实。 */
export function nullExecution(s: Sample, f: NativeFault | undefined = s.fault?.value): boolean {
  const open = s.open?.value
  return !!f?.nullExecution && !!open && [0x7e, 0x1000007e].includes(open.code) &&
    av(open.args[0]) && av(f.exceptionCode) && !!address(open.args[2]) && !!address(open.args[3]) &&
    f.exceptionRecord === 'match' && f.contextIP === 'match' && f.mapping === 'missing' && !f.moduleId &&
    !f.module && f.accessStatus === 'verified' && f.access === 'execute' &&
    [open.args[1], f.ip, f.savedIP, f.exceptionAddress, f.accessAddress].every(v => address(v) === 0n)
}

export function accessStatus(s: Sample, f: NativeFault | undefined = s.fault?.value): NativeFault['accessStatus'] | 'unverified' {
  const open = s.open?.value
  if (!open || ![0x7e, 0x1000007e].includes(open.code)) return
  // 只核对访问操作和目标。对页面调入异常，是否核实第三槽由 pageFailure 独立判定。
  if (isInPage(s)) {
    if (!f?.inPageStatus || f.accessStatus || f.nullExecution || f.exceptionRecord !== 'match' ||
      !address(open.args[2]) || !inPage(f.exceptionCode) || !same(f.ip, open.args[1]) ||
      !same(f.ip, f.exceptionAddress)) return 'unverified'
    if (f.inPageStatus === 'missing_parameters' || f.inPageStatus === 'unknown_operation') return f.inPageStatus
    if ((f.inPageStatus === 'available') === !!f.detailed) return 'unverified'
    return f.access && address(f.accessAddress) !== undefined ? 'verified' : 'unverified'
  }
  if (!av(open.args[0])) return
  if (!f || f.inPageStatus || f.exceptionRecord !== 'match' || !av(f.exceptionCode)) return 'unverified'
  if (f.nullExecution) return nullExecution(s, f) ? 'verified' : 'unverified'
  if (!same(f.ip, open.args[1]) || !same(f.ip, f.exceptionAddress)) return 'unverified'
  if (f.accessStatus === 'missing_parameters' || f.accessStatus === 'unknown_operation') return f.accessStatus
  return f.access && address(f.accessAddress) !== undefined ? 'verified' : 'unverified'
}

// 两个追加动作的参数只能来自既有现场。模型与 UI 均无法提供地址、线程或操作码。
export function canPowerDetails(s: Sample, p: NativePower | undefined = s.power?.value) {
  const open = s.open?.value
  if (!p || open?.code !== 0x9f || p.subtype !== Number(open.args[0])) return false
  const kernels = s.modules.filter(m => m.loaded && /^(ntoskrnl|ntkrnlmp|ntkrnlpa|ntkrpamp)\.exe$/i.test(m.name))
  return kernels.length === 1 && kernels[0]!.symbolState === 'matched' &&
    (p.subtype === 3 && same(open.args[3], p.irp) || p.subtype === 4 && powerThreadVerified(s, p))
}

export function canFaultDetails(s: Sample, f: NativeFault | undefined = s.fault?.value) {
  if (!f || f.contextIP === 'mismatch' || accessStatus(s, f) !== 'verified') return false
  if (!isInPage(s)) return true
  return f.contextIP === 'match' ? !!address(s.open?.value.args[3]) && same(f.savedIP, f.ip)
    : f.contextIP === 'missing' && !f.savedIP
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
  let found: NativeModule | undefined
  for (const m of s.modules) {
    if (!m.loaded) continue
    const base = address(m.base), end = address(m.end)
    const inside = !!base && !!end && pointer >= base && pointer < end
    if (m.id !== id && !inside) continue
    if (found || m.id !== id || !inside || !Number.isSafeInteger(m.size) || base + BigInt(m.size) !== end) return
    found = m
  }
  return found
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
  const p = s.power?.value
  if (!p || !s.power || !powerThreadVerified(s)) return
  const pointer = p.subtype === 3 ? p.requestThread : p.blockedThread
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
