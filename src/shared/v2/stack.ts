import { displayAddress, type Sample } from './case'
import type { NativeLocation, NativeThread } from './native'
import { mappedModule, powerThreadVerified } from './operation'

const hex = (s?: string) => (s && /^0x[a-f0-9]{1,16}$/i.test(s) ? BigInt(s) : undefined)

/** 故障指令和栈帧共用同一定位。只有返回 moduleId 时才可据此提名模块。 */
export function framePosition(sample: Sample, f: NativeLocation) {
  const m = mappedModule(sample, f.ip, f.mapping, f.moduleId)
  if (!m) return { label: f.mapping === 'missing' ? '未映射' : '映像范围待核实' }
  const rva = BigInt(f.ip) - BigInt(m.base)
  const relative = m.name + ' + 0x' + rva.toString(16)
  const delta = hex(f.displacement)
  if (f.rva !== undefined && hex(f.rva) !== rva)
    return { label: relative, recomputed: true, note: '记录的相对地址与范围推算不一致，按映像基址复算' }
  if (
    f.symbol &&
    (m.symbolState === 'matched' || m.symbolState === 'exports') &&
    delta !== undefined &&
    delta <= rva
  ) {
    const nearest = m.symbolState === 'exports' ? '最近导出' : delta ? '最近符号' : '符号起点'
    return { label: f.symbol + ' + ' + displayAddress(f.displacement), note: nearest, relative, moduleId: m.id }
  }
  return { label: relative, moduleId: m.id, note: f.symbol ? '符号或位移未核实' : undefined }
}

export function stackChoice(s: Sample, chosenRef: string) {
  const linked = powerThreadVerified(s) ? s.power?.value.threadId : undefined
  const role = s.power?.value.subtype === 4 ? 'PnP 持锁线程' : '请求关联线程'
  const usable = s.stacks.filter((st) => st.value.frames.length)
  const related = linked ? usable.find((st) => st.value.threadId === linked) : undefined
  const exception = usable.find((st) => st.value.threadId === 'exception')
  const selected =
    usable.find((st) => st.ref === chosenRef) ??
    exception ??
    related ??
    usable.find((st) => st.value.threadId === 'current') ??
    usable[0]
  const labels = (id: string) =>
    id === 'exception' ? '异常上下文' : id === 'current' ? '当前线程' : id === linked ? role + ' · ' + id : id
  const expectAssociated = !!(s.power?.value.blockedThread || s.power?.value.requestThread || linked)
  const expectException = [0x7e, 0x1000007e, 0x3b].includes(s.open?.value.code ?? 0)
  const missing = expectAssociated && !related ? role : expectException && !exception ? '异常上下文' : undefined
  return { selected, labels, missing }
}

export function idDisplay(id?: string) {
  const n = hex(id)
  return n === undefined ? '—' : n.toString(10) + ' (' + displayAddress(id) + ')'
}
/** 只在已经取得的线程页内筛选，接受调试器地址和十进制 PID、TID。 */
export function threadMatches(t: NativeThread, q: string) {
  const term = q.trim().toLowerCase().replaceAll('`', '')
  if (!term) return true
  const field = /^(pid|tid)\s*[:=]\s*(0x[a-f0-9]+|\d+)$/.exec(term)
  if (field) {
    const value = hex(field[1] === 'pid' ? t.pid : t.tid)
    return value !== undefined && field[2]!.length <= 20 && value === BigInt(field[2]!)
  }
  return [
    t.id,
    t.address,
    t.process,
    idDisplay(t.pid),
    idDisplay(t.tid),
    t.state === 5 ? '等待' : '',
    t.current ? '当前' : ''
  ]
    .join(' ')
    .toLowerCase()
    .includes(term)
}
