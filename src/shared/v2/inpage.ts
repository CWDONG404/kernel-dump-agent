import type { CaseFile, Sample } from './case'
import { inPageCategory, type NativeFault } from './native'
import { canFaultDetails, isInPage } from './operation'

const meanings = {
  '0xc00000b5': ['STATUS_IO_TIMEOUT', 'I/O 超时', '检查同一时间窗内的请求延迟、超时、重试和重置记录。'],
  '0xc0000185': [
    'STATUS_IO_DEVICE_ERROR',
    '设备 I/O 错误',
    '对照同机设备事件、请求路径和重试记录，不能据此判定硬件损坏。'
  ],
  '0xc000009d': ['STATUS_DEVICE_NOT_CONNECTED', '设备未连接', '检查设备断开、热插拔与电源切换的时间线。'],
  '0xc000000e': ['STATUS_NO_SUCH_DEVICE', '设备不存在', '核对目标设备是否仍存在、请求指向及移除时序。'],
  '0xc000009a': ['STATUS_INSUFFICIENT_RESOURCES', '资源不足', '核对同期资源使用、分配失败和内存压力记录。']
} as const

export function ioMeaning(code: string) {
  const [name, label, next] = Object.hasOwn(meanings, code)
    ? meanings[code as keyof typeof meanings]
    : ['未收录的 NTSTATUS', '其他错误', '保留下层状态原值，核对该状态的定义和同机事件记录。']
  return { name, label, next }
}

// 原生协议校验之外，重开历史也要核对当前现场和派生类别。unknown 不意味着两台设备相同。
export function pageFailure(s: Sample, f: NativeFault | undefined = s.fault?.value) {
  if (
    !isInPage(s) ||
    !f?.detailed ||
    f.inPageStatus !== 'verified' ||
    !canFaultDetails(s, f) ||
    !f.ioStatus ||
    !f.ioCategory ||
    inPageCategory(f.ioStatus) !== f.ioCategory ||
    !f.targetClass ||
    !f.targetMapping ||
    !f.targetPage
  )
    return
  const { name, label, next } = ioMeaning(f.ioStatus)
  const short = f.ioCategory === 'other' ? label + ' ' + f.ioStatus : label
  return {
    code: f.ioStatus,
    category: f.ioCategory,
    name,
    display: f.ioCategory === 'other' ? '其他错误（原始状态仅留本机）' : label,
    label: short,
    next,
    text: label + '（' + name + ' · ' + f.ioStatus + '）'
  }
}

export function pageCheck(s: Sample) {
  if (!isInPage(s)) return
  const f = s.fault?.value,
    result = pageFailure(s)
  if (result) return { text: '下层报告' + result.text + '。', next: result.next, result }
  const available = f?.inPageStatus === 'available' && canFaultDetails(s)
  const text = available
    ? '尚未核实下层 I/O 状态。'
    : f?.inPageStatus === 'invalid_status'
      ? '第三个异常参数无法核实为 NTSTATUS 错误。'
      : f?.exceptionRecord === 'mismatch' || f?.contextIP === 'mismatch'
        ? '异常记录或保存的指令地址冲突，无法解释下层状态。'
        : '异常记录缺失或参数不足，无法核实下层 I/O 状态。'
  const next = available
    ? '核对异常记录第三个参数，区分超时、设备错误和资源不足。'
    : '补充可读的完整异常记录和同机同时间窗的 I/O 事件。'
  return { text, next, result: undefined }
}

/** 同一份前缀之后的失败不作为成功缓存，也不应被下一轮模型自动重试。手动重试仍可用。 */
export function failedPageAttempt(file: CaseFile, s: Sample) {
  if (!isInPage(s) || !s.fault || s.fault.value.detailed) return
  const latest = file.evidence.findLast(
    (e) =>
      e.target === s.id &&
      e.epoch === s.epoch &&
      e.source === 'dbgeng' &&
      (e.op === 'faultDetails' || e.id === s.fault?.ref)
  )
  return latest?.op === 'faultDetails' && latest.coverage === 'failed' ? latest : undefined
}

export const ioLimit = '调入失败的位置不能证明具体设备、请求链或驱动责任。'
