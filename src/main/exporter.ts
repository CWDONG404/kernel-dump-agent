import { app, dialog } from 'electron'
import { writeFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import type { ReportV1 } from '../shared/contracts'
import { redactReportForExport } from './report'
import { renderReportHtml } from './html-report'

export async function exportReport(report: ReportV1, format: 'html' | 'json'): Promise<string | null> {
  const label = report.bugcheck.code.replace(/[^0-9a-z]/gi, '') || 'unknown'
  const extension = format === 'html' ? 'html' : 'json'
  const result = await dialog.showSaveDialog({
    title: '导出脱敏分析报告',
    defaultPath: join(app.getPath('documents'), `kernel-report-${label}${report.source === 'kimi' ? '-review' : ''}.${extension}`),
    filters: [
      format === 'html'
        ? { name: 'HTML 报告', extensions: ['html'] }
        : { name: 'JSON 报告', extensions: ['json'] }
    ]
  })
  if (result.canceled || !result.filePath) return null
  if (extname(result.filePath).toLowerCase() !== '.' + extension) throw new Error('文件后缀与导出格式不符')
  const content = format === 'html' ? renderReportHtml(report) : `${JSON.stringify(redactReportForExport(report), null, 2)}\n`
  await writeFile(result.filePath, content, 'utf8')
  return result.filePath
}
