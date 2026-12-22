import { AssessmentSchema, type ReportV1, type SessionSummary } from '../shared/contracts'
import { buildLocalReport, redactReportForExport } from './report'
import { redactEvidence, redactText } from './redaction'

export function localReport(session: SessionSummary): ReportV1 | undefined {
  const { report, localAssessment } = session
  if (!report || report.source === 'local') return report
  if (!localAssessment) return undefined
  const { joint: _joint, ...base } = report
  return { ...base, ...localAssessment, source: 'local', apiUsage: undefined, review: undefined }
}

// 旧报告只在内存中重算首屏。保留原始意见、生成时间和磁盘记录，不触发模型或调试器。
export function withBrief(report: ReportV1) {
  if (report.brief) return report
  const fresh = buildLocalReport(report.sessionId, report.dump, report.evidence)
  return report.source==='local'
    ? { ...report,brief:fresh.brief,summary:fresh.summary,rootCause:fresh.rootCause,hypotheses:fresh.hypotheses,
      remediation:fresh.remediation,uncertainties:fresh.uncertainties }
    : { ...report,brief:fresh.brief }
}

// 列表只含索引。打开记录后也只交给页面脱敏的内容，原文按条读取。
export function sessionView(session: SessionSummary): SessionSummary {
  const report = session.report ? redactReportForExport(withBrief(session.report)) : undefined
  const previous = session.localAssessment ? localReport(session) : undefined
  const evidence = report?.evidence ?? redactEvidence(session.evidence).map(item => ({
    ...item, content: item.redactedContent
  }))
  return {
    ...session, evidence, report,
    localAssessment: previous ? AssessmentSchema.parse(redactReportForExport(withBrief(previous))) : undefined,
    dump: { ...session.dump, path: '', fingerprint: '' },
    hypotheses: report?.hypotheses ?? [],
    error: session.error ? redactText(session.error) : undefined,
    events: session.events.filter(event => event.type !== 'reasoning.delta').map(event => ({
      ...event, message: redactText(event.message), detail: undefined
    }))
  }
}
