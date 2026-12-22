import type { ReportV1 } from '../shared/contracts'
import { argumentLabels } from '../shared/bugcheck'
import { escapeHtml as h } from './utils'
import { redactReportForExport } from './report'

const confidence = { low: '低', medium: '中', high: '高' }
const status = { candidate: '待核实', supported: '有支持证据', rejected: '已排除' }

export function renderReportHtml(input: ReportV1): string {
  const report = redactReportForExport(input)
  const number = (id: string) => h(id.replace(/^ev-0*/, '').padStart(2, '0'))
  const refs = (ids: string[]) => [...new Set(ids)].map(id => {
    const index = report.evidence.findIndex(item => item.id === id)
    return index === -1 ? '' : `<a href="#ev-${index}">${number(id)}</a>`
  }).join(' ')
  const section = (heading: string, items: string[]) => items.length
    ? `<section><h2>${heading}</h2><ul>${items.map(item => `<li>${h(item)}</li>`).join('')}</ul></section>` : ''
  const sources = report.evidence.map((item, i) => `<article id="ev-${i}">
    <small>${number(item.id)} &nbsp; ${h(item.command || item.category)}</small>
    <h3>${h(item.title)}</h3><pre>${h(item.redactedContent)}</pre><a href="#top">回到摘要 ↑</a></article>`).join('')
  const { bugcheck, rootCause, review } = report
  const labels = argumentLabels(bugcheck.code, bugcheck.parameters[0])
  const evidenceTitle = review?.mode === 'loop' ? '多轮复核' : '单次复核'
  const ending = { finished: '模型已提交结论', exhausted: '已读完授权范围', budget: '达到轮数上限', no_match: '未找到新的地址匹配' }
  const trace = review ? `<section><h2>${evidenceTitle}　 /　 ${review.rounds.length} 轮</h2>
    <p>${h(report.apiUsage?.model ?? 'Kimi')} 　·　 ${ending[review.stop]} 　·　 仅校验了证据范围与部分字段，判断仍需人工核对。</p>
    <small>授权范围　${refs(review.allowedIds)}</small>
    <ol>${review.rounds.map(step => `<li>${step.tool === 'trace_reference'
      ? '追踪 ' + h(step.reference ?? '') : step.tool === 'read_evidence' ? '按编号补查' : '首轮读取'}　
      ${refs(step.addedIds) || '没有新增证据'}</li>`).join('')}</ol>
  </section>` : ''
  const label = bugcheck.code === 'unknown' ? '未识别' : bugcheck.code.toUpperCase().replace(/^0X/, '0x')
  const shownTime = report.generatedAt.replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC')
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>内核转储复核 · ${h(label)}</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#eef3f0;color:#1c3434;font:15px/1.75 "Segoe UI","Microsoft YaHei UI",sans-serif}
main{margin:32px auto;max-width:1024px;padding:clamp(18px,5vw,65px);background:white;border-top:6px solid #09675c;overflow-wrap:anywhere}
header,footer,section,article{border-bottom:1px solid #d9e5df;padding:19px 0}header{display:flex;flex-wrap:wrap;justify-content:space-between;gap:12px}
header b{color:#09675c}h1{margin:0;font:600 clamp(22px,4vw,36px)/1.4 Consolas,monospace;letter-spacing:-.04em}
h1 strong{color:#09675c;margin-right:16px}h2{font-size:17px;margin:0 0 8px;color:#09675c}
h3{font-size:16px;margin:8px 0}small,footer,header{color:#53697c;font-size:13px}p{margin:6px 0 12px}
code,pre,small,a{font-family:Consolas,"Microsoft YaHei UI",monospace}pre{white-space:pre;overflow:auto;tab-size:8;padding:16px;background:#13292d;color:#e4f5ef;font-size:13px;border-radius:7px}
a{display:inline-block;padding:2px 8px;background:#e8f3ee;color:#09675c;font-size:13px;text-underline-offset:3px}
article:target{outline:3px solid #75b7a5;outline-offset:6px;scroll-margin-top:16px}
ul{margin:0;padding-left:22px}li+li{margin-top:7px}footer{border-bottom:0}
@media print{pre{white-space:pre-wrap;overflow:visible;background:#fff;color:#13292d;overflow-wrap:anywhere}body{background:white}main{padding:0;margin:0}article a{display:none}h2,h3,small{break-after:avoid}#sources{break-before:page}}
</style></head><body><main id="top">
<header><b>Kernel Dump Agent Pro　 /　 内核转储复核${report.synthetic ? '　·　合成示例' : ''}</b><span>${h(shownTime)}　 ·　 ${report.source === 'kimi' ? 'Kimi 复核' : '本地分析'}</span></header>
<section><h1><strong>${h(label)}</strong>${h(bugcheck.name)}</h1>
<small>${bugcheck.parameters.map((arg, i) => 'Arg ' + (i + 1) + ' ' + h(labels[i] ?? '') + '　' + h(arg)).join('　　 ')}</small><p>${h(report.summary)}</p>
<small>${h(report.symbolHealth.summary)}</small></section>
<section><h2>主要线索　 /　 置信度${confidence[rootCause.confidence]}</h2><h3>${h(rootCause.title)}</h3>
<p>${h(rootCause.explanation)}</p>${refs(rootCause.evidenceIds)}</section>
${trace}
${report.hypotheses.filter(item => report.source !== 'local' || (item.title !== rootCause.title && item.title !== '证据不足，暂不归因')).map(item => `<section><small>${status[item.status]} · 置信度${confidence[item.confidence]}</small>
<h3>${h(item.title)}</h3><p>${h(item.rationale)}</p>${refs(item.evidenceIds)}</section>`).join('')}
${section('相关因素', report.contributingFactors)}${section('下一步核查', report.remediation)}${section('尚未确认', report.uncertainties)}
<h2 id="sources">调试证据　 /　 全部 ${report.evidence.length} 条</h2>${sources}
<footer>Kernel Dump Agent Pro ${h(report.analyzerVersion)}　 ·　 已按规则过滤常见标识，分享前请复查业务名称与上下文。</footer>
</main></body></html>`
}
