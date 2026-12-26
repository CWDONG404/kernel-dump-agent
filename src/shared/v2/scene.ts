import type { Sample } from './case'
import { accessStatus, nullExecution, pdoCheck, powerThreadVerified } from './operation'

// 微软 MS-ERREF、Bug Check 0x7E 和 EXCEPTION_RECORD 的有限查表，未收录的类型只显示原始码。
// 名称和释义只能解释记录，不据此推断损坏原因、传入值或责任。
const knownExceptions = {
  '80000002': ['STATUS_DATATYPE_MISALIGNMENT', '数据地址未对齐'],
  '80000003': ['STATUS_BREAKPOINT', '命中断点或断言'],
  c0000005: ['STATUS_ACCESS_VIOLATION', '内存访问违规'],
  c0000006: ['STATUS_IN_PAGE_ERROR', '调入所需数据页时出错'],
  c000001d: ['STATUS_ILLEGAL_INSTRUCTION', '非法指令'],
  c000008c: ['STATUS_ARRAY_BOUNDS_EXCEEDED', '数组越界异常'],
  c000008e: ['STATUS_FLOAT_DIVIDE_BY_ZERO', '浮点除零'],
  c0000094: ['STATUS_INTEGER_DIVIDE_BY_ZERO', '整数除零'],
  c0000095: ['STATUS_INTEGER_OVERFLOW', '整数溢出'],
  c0000096: ['STATUS_PRIVILEGED_INSTRUCTION', '特权指令异常'],
  c00000fd: ['STATUS_STACK_OVERFLOW', '栈溢出']
} as const

export function exceptionName(value?: string) {
  if (!value || !/^0x[0-9a-f]{1,16}$/i.test(value)) return
  const numeric = BigInt(value)
  const code = BigInt.asUintN(32, numeric)
  if (code !== numeric && BigInt.asUintN(64, BigInt.asIntN(32, code)) !== numeric) return
  const key = code.toString(16)
  if (!Object.hasOwn(knownExceptions, key)) return
  const [name, title] = knownExceptions[key as keyof typeof knownExceptions]
  return { name, title }
}
export function stopException(s: Sample) {
  const open = s.open?.value
  if (open && [0x7e, 0x1000007e, 0x3b, 0x1e].includes(open.code)) return exceptionName(open.args[0])
}

// 0x9F 仅子型 4 的第二个参数是秒数。保留原始十六进制，不借用其他子型的地址来换算。
export function pnpTimeout(s: Sample) {
  const open = s.open?.value
  if (!open || open.code !== 0x9f || !/^0x0*4$/i.test(open.args[0] ?? '')) return
  const raw = open.args[1] ?? ''
  if (/^0x[0-9a-f]{1,16}$/i.test(raw)) return BigInt(raw).toString() + ' 秒'
}

export type CheckText = {
  label: string
  state: 'fact' | 'conflict' | 'missing'
  text: string
}
export function pdoText(s: Sample): CheckText | undefined {
  if (s.power?.value.subtype !== 3 || !s.power.value.layers.some((l) => l.current)) return
  const check = pdoCheck(s)
  if (check === 'matched')
    return { state: 'fact', label: '设备相符', text: '当前 IRP 设备与 PDO 附加链相互印证。' }
  if (check === 'not_seen')
    return {
      state: 'conflict',
      label: '未见当前设备',
      text: '沿 PDO 附加链读到末端，未见当前 IRP 设备。请复核对象及附加时序。'
    }
  if (check === 'incomplete')
    return { state: 'missing', label: '链未读全', text: 'PDO 附加链未能完整读取，不能排除当前 IRP 设备。' }
  return { state: 'missing', label: '待核实', text: '尚未核实当前 IRP 设备与 PDO 附加链的对应关系。' }
}
export function threadText(s: Sample): CheckText | undefined {
  if (s.power?.value.subtype !== 4) return
  return powerThreadVerified(s)
    ? { state: 'fact', label: '对象已核', text: '已核验第 3 参数对应的 PnP 持锁线程对象。' }
    : {
        state: 'missing',
        label: '对象待核',
        text: '尚未核验第 3 参数所指的线程对象。当前 CPU 栈不能代替该线程的栈。'
      }
}
export function accessText(s: Sample): CheckText | undefined {
  if (!s.fault) return
  switch (accessStatus(s)) {
    case 'unknown_operation':
      return { state: 'missing', label: '操作未知', text: '访问类型编码无法识别，访问目标未核实。' }
    case 'missing_parameters':
      return { state: 'missing', label: '参数不全', text: '异常记录中的访问参数不全，访问类型和目标未核实。' }
    case 'unverified':
      return { state: 'missing', label: '记录待核', text: '缺少与停止参数一致的访问记录，访问类型和目标未核实。' }
    case 'verified':
      if (nullExecution(s))
        return { state: 'fact', label: '零地址执行', text: '异常记录、保存的 RIP 与停止参数印证了零地址执行。' }
      return { state: 'fact', label: '参数已核', text: '异常记录给出了访问类型与目标地址。' }
  }
}
