import type { ReportV1 } from './contracts'

export const confidenceLabel = { low: '低', medium: '中', high: '高' }
export const offsetLabel = (basis: string) => basis === 'pool' ? '释放调用返回点' : basis === 'trap' ? '栈上偏移' : '模块内偏移'

export function aiNote(report: ReportV1) {
  if (report.synthetic) return '合成示例，仅在本机演示'
  if (report.fromHtml) return '只重读导出证据，未调用 AI'
  if (report.joint) return (report.apiUsage?.model ?? 'Kimi') + ' · ' + report.joint.rounds.length + ' 轮'
  if (report.source === 'kimi') return '已完成手动复核'
  switch (report.aiOutcome) {
    case 'offline': return '这次分析未开启 AI'
    case 'unsupported': return '旧版跳过了这个停止码，未调用模型'
    case 'unavailable': return '没有能安全发送的有效诊断特征，未调用模型'
    case 'failed': return 'AI 未返回可用判断，已保留本地结论'
    case 'cancelled': return '已取消 AI 诊断，保留本地结论'
    case 'interrupted': return '上次诊断中断，未自动重试'
    case 'pending': return '正在准备匿名特征'
    default: return '这份记录只包含本地判断'
  }
}

export function issueSummary(report:ReportV1) {
  const {brief, joint, bugcheck} = report
  if (!brief) return report.summary
  const code = bugcheck.code.replace(/^0x(.+)$/,(_,n:string)=>'0x'+n.toUpperCase())
  return [
    (report.synthetic?'【合成示例】':'') + (report.fromHtml?'【依据导出记录，未核对原文件】':'') + '【蓝屏 ' + code + '】' + brief.cause,
    (['none','system','conflict'].includes(brief.basis)?'驱动定位　':'优先排查　') + brief.subject + (brief.offset ? '（' + offsetLabel(brief.basis) + ' +' + brief.offset + '）' : '') +
      '　定位可信度' + confidenceLabel[brief.confidence],
    ...brief.reasons.map(r => '依据　' + r.text + (r.evidenceIds.length ? '〔' +
      r.evidenceIds.map(id=>id.replace(/^ev-0*/,'').padStart(2,'0')).join('、') + '〕' : '')),
    '判断边界　' + brief.limit,
    '下一步　' + brief.next,
    ...(brief.followUp ? ['开发核对　' + brief.followUp] : []),
    ...(joint?.focus ? ['AI 优先判断　' + joint.focus] : []),
    ...(joint ? ['AI 复测　' + joint.next,'如何区分　' + joint.insight] : [])
  ].join('\n')
}
