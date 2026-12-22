import type { SessionSummary } from '../shared/contracts'
import { redactReportForExport } from './report'
import { redactEvidence, redactText } from './redaction'

// 列表只含索引。打开记录后也只交给页面脱敏的内容，原文按条读取。
export function sessionView(session: SessionSummary): SessionSummary {
  const report = session.report ? redactReportForExport(session.report) : undefined
  const evidence = report?.evidence ?? redactEvidence(session.evidence).map(item => ({
    ...item, content: item.redactedContent
  }))
  return {
    ...session, evidence, report,
    dump: { ...session.dump, path: '', fingerprint: '' },
    hypotheses: report?.hypotheses ?? [],
    error: session.error ? redactText(session.error) : undefined,
    events: session.events.filter(event => event.type !== 'reasoning.delta').map(event => ({
      ...event, message: redactText(event.message), detail: undefined
    }))
  }
}
