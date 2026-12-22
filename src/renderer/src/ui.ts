import type { AnalysisState, EvidenceCategory, SessionSummary } from '../../shared/contracts'

export const api = window.kernelDump
export const states: Record<AnalysisState, string> = {
  idle: '准备中', local_scanning: '本地分析中', awaiting_cloud_consent: '本地分析完成',
  cloud_analyzing: 'AI 诊断中', verifying: '核对依据中', completed_ai: '已复核',
  completed_local: '本地报告', failed: '分析失败', cancelled: '已取消'
}
export const categories: Record<EvidenceCategory, string> = {
  dump: '转储', symbols: '符号', bugcheck: '停止码', stack: '调用栈', modules: '模块',
  thread: '线程', locks: '锁', blackbox: '黑匣子', system: '系统', diagnostic: '诊断'
}

export function isActive(state: AnalysisState) {
  return ['idle', 'local_scanning', 'cloud_analyzing', 'verifying'].includes(state)
}

export function describeError(error: unknown): string {
  if (!(error instanceof Error)) return '操作未完成，请重试'
  const msg = error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
  if (/\bENOENT\b/.test(msg)) return '找不到文件，请检查文件是否已移动。'
  if (/\b(?:EACCES|EPERM)\b/.test(msg)) return '文件不可访问，请检查读写权限。'
  if (/\bENOSPC\b/.test(msg)) return '磁盘空间不足，请清理后重试。'
  return msg.slice(0, 240)
}

export const stopCode = (value?: string) =>
  value && value !== 'unknown' ? value.toUpperCase().replace(/^0X/, '0x') : '未识别'

export function stamp(value: string, clockOnly = false) {
  const date = new Date(value)
  if (Number.isNaN(date.valueOf())) return '—'
  const part = (n: number) => String(n).padStart(2, '0')
  const clock = part(date.getHours()) + ':' + part(date.getMinutes())
  return clockOnly ? clock + ':' + part(date.getSeconds())
    : part(date.getMonth() + 1) + '/' + part(date.getDate()) + ' ' + clock
}

export const sizeOf = (n: number) => n >= 1024 ** 3 ? (n / 1024 ** 3).toFixed(2) + ' GiB'
  : n >= 1024 ** 2 ? (n / 1024 ** 2).toFixed(1) + ' MiB' : Math.ceil(n / 1024) + ' KiB'

export const seq = (id: string) => id.replace(/^ev-0*/i, '').padStart(2, '0')

export function lastReviewProblem(session: SessionSummary) {
  if (!session.report || !['completed_local', 'completed_ai'].includes(session.state)) return
  if (session.error) return session.error
  const event = [...session.events].reverse().find(event => event.phase === 'kimi' || event.phase === 'joint' ||
    (event.phase==='engine' && event.type==='warning' && event.message.includes('读取中断')) ||
    (event.type === 'state.changed' && /取消复核|开始多轮复核|开始单次复核|已完成复核/.test(event.message)))
  if (event?.type === 'warning' || event?.message.includes('取消复核')) return event.message
}

export type Pane = 'overview' | 'evidence' | 'activity'
