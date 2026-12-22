import type { ReportV1 } from './contracts'

export const confidenceLabel = { low: '低', medium: '中', high: '高' }
export const offsetLabel = (basis: string) => basis === 'trap' ? '栈上偏移' : '模块内偏移'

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
    ...(joint ? ['AI 诊断　' + joint.insight,'复测建议　' + joint.next] : [])
  ].join('\n')
}
