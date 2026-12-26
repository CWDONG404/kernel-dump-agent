import { stopCode, type CaseFile, type Target } from '../../shared/v2/case'
import { windbgChecks } from '../../shared/v2/windbg'

/** 对照栏和带参命令始终来自同一条有效的本样本记录，不从最近一次尝试或其他样本补齐。 */
export function manualContext(file: CaseFile, id: Target) {
  const samples = file.samples.filter((s) => s.id === id)
  const sample = samples.length === 1 ? samples[0] : undefined
  const ref = sample?.open?.ref
  const matches = ref && /^E\d{3,12}$/.test(ref) ? file.evidence.filter((e) => e.id === ref) : []
  const row = matches.length === 1 ? matches[0] : undefined
  const valid =
    !file.replay &&
    row &&
    row.target === id &&
    row.source === 'dbgeng' &&
    row.epoch === sample?.epoch &&
    (row.op === 'open' || row.op === 'reopen') &&
    (row.coverage === 'complete' || row.coverage === 'partial') &&
    !file.samples.some((s) => s !== sample && s.open?.ref === ref)
  const open = valid ? sample?.open?.value : undefined
  const code =
    open && Number.isInteger(open.code) && open.code >= 0 && open.code <= 0xffffffff
      ? stopCode(open.code)
      : undefined
  const args = Array.from({ length: 4 }, (_, i) => {
    const value = Array.isArray(open?.args) ? open.args[i] : undefined
    return typeof value === 'string' && /^0x[0-9a-f]{1,16}$/i.test(value) ? value : undefined
  })
  const complete = code && open?.args?.length === 4 && args.every(Boolean)
  const checks = windbgChecks(complete ? open : undefined)
  if (!complete) checks[0]!.purpose = '请在 WinDbg 确认原件和诊断参数，当前仅列通用命令。'
  const notice = !open
    ? '未找到本样本可核对的打开记录。'
    : !complete
      ? '诊断码或参数不全，无法核对完整现场。'
      : sample?.symbolSnapshot
        ? '当前保留上次成功的现场，符号环境已变更。'
        : row?.coverage === 'partial'
          ? '打开记录覆盖不全，请对照原文核实。'
          : undefined
  return { ref: open ? ref : undefined, code, args, checks, notice }
}
