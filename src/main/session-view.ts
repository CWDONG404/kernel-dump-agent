import { AssessmentSchema, type ReportV1, type SessionSummary } from '../shared/contracts'
import { buildLocalReport, redactReportForExport } from './report'
import { redactEvidence, redactText } from './redaction'

export function localReport(session: SessionSummary): ReportV1 | undefined {
  const { report, localAssessment } = session
  if (!report || report.source === 'local') return report
  if (!localAssessment) return undefined
  const { joint: _joint, ...base } = report
  const restored = { ...base, ...localAssessment, source: 'local' as const, apiUsage: undefined, review: undefined }
  // 对照页代表本地判断，联合诊断前的一瞬间不应在对照中永久显示为等待。
  if (restored.aiOutcome==='pending') delete restored.aiOutcome
  return restored
}

// 旧报告只在内存中重算首屏。保留原始意见、生成时间和磁盘记录，不触发模型或调试器。
export function withBrief(report: ReportV1, events:SessionSummary['events'] = []) {
  const old = !report.brief || /^0\.[0-4]\./.test(report.analyzerVersion)
  let view = report
  if (old && !report.synthetic && !report.fromHtml && report.evidence.length) {
    const fresh = buildLocalReport(report.sessionId,report.dump,report.evidence)
    if (fresh.bugcheck.code !== 'unknown' && (fresh.bugcheck.code === report.bugcheck.code || report.bugcheck.code==='unknown')) {
      const derived = {brief:fresh.brief,bugcheck:fresh.bugcheck,refreshed:true}
      view = report.source==='local'
        ? { ...report,...derived,summary:fresh.summary, rootCause:fresh.rootCause, hypotheses:fresh.hypotheses,
          remediation:fresh.remediation,uncertainties:fresh.uncertainties,symbolHealth:fresh.symbolHealth }
        : { ...report,...derived }
    }
  }
  if (view.source !== 'local' || view.aiOutcome || view.fromHtml || view.synthetic) return view
  const last = events.filter(event=>event.type==='state.changed').at(-1)?.message
  const aiOutcome:ReportV1['aiOutcome'] = last?.includes('当前停止码缺少可核对') ? 'unsupported' :
    events.some(e=>e.phase==='joint' && e.type==='warning') ? 'failed' :
    last==='本地诊断完成' ? 'offline' : 'legacy'
  return { ...view, aiOutcome }
}

// 列表只含索引。打开记录后也只交给页面脱敏的内容，原文按条读取。
export function sessionView(session: SessionSummary): SessionSummary {
  const report = session.report ? redactReportForExport(withBrief(session.report,session.events)) : undefined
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
