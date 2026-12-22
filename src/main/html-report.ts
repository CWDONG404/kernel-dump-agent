import type { ReportV1 } from '../shared/contracts'
import { escapeHtml as h } from './utils'
import { redactReportForExport } from './report'

const confidence = { low: '低', medium: '中', high: '高' }
const status = { candidate: '待核实', supported: '有支持证据', rejected: '已排除' }

export function renderReportHtml(input: ReportV1): string {
  const report = redactReportForExport(input)
  const refs = (ids: string[]) => ids.map(id => {
    const index = report.evidence.findIndex(item => item.id === id)
    return index === -1 ? '' : `<a href="#ev-${index}">${h(id)}</a>`
  }).join(' ')
  const section = (heading: string, items: string[]) => items.length
    ? `<section><h2>${heading}</h2><ul>${items.map(item => `<li>${h(item)}</li>`).join('')}</ul></section>` : ''
  const sources = report.evidence.map((item, i) => `<article id="ev-${i}">
    <small>${h(item.id)} &nbsp; ${h(item.command || item.category)}</small>
    <h3>${h(item.title)}</h3><pre>${h(item.redactedContent)}</pre><a href="#top">回到摘要 ↑</a></article>`).join('')
  const { bugcheck, rootCause } = report
  const label = bugcheck.code === 'unknown' ? '未识别' : bugcheck.code.toUpperCase().replace(/^0X/, '0x')
  const shownTime = report.generatedAt.replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC')
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>内核转储复核 · ${h(label)}</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#edf1f5;color:#182a39;font:15px/1.75 "Segoe UI","Microsoft YaHei UI",sans-serif}
main{margin:32px auto;max-width:1024px;padding:clamp(18px,5vw,65px);background:white;border-top:6px solid #1166b1;overflow-wrap:anywhere}
header,footer,section,article{border-bottom:1px solid #dde4ea;padding:19px 0}header{display:flex;flex-wrap:wrap;justify-content:space-between;gap:12px}
header b{color:#104977}h1{margin:0;font:600 clamp(22px,4vw,36px)/1.4 Consolas,monospace;letter-spacing:-.04em}
h1 strong{color:#156cb8;margin-right:16px}h2{font-size:17px;margin:0 0 8px;color:#1166a2}
h3{font-size:16px;margin:8px 0}small,footer,header{color:#53697c;font-size:13px}p{margin:6px 0 12px}
code,pre,small,a{font-family:Consolas,"Microsoft YaHei UI",monospace}pre{white-space:pre-wrap;word-break:break-word;padding:16px;background:#f3f6f9;font-size:13px;border-left:3px solid #9cb9cf}
a{display:inline-block;padding:2px 8px;background:#ebf3ff;color:#125d9d;font-size:13px;text-underline-offset:3px}
article:target{outline:3px solid #8ebceb;outline-offset:6px;scroll-margin-top:16px}
ul{margin:0;padding-left:22px}li+li{margin-top:7px}footer{border-bottom:0}
@media print{body{background:white}main{padding:0;margin:0}article a{display:none}h2,h3,small{break-after:avoid}#sources{break-before:page}}
</style></head><body><main id="top">
<header><b>Kernel Dump Agent　 /　 内核转储复核${report.synthetic ? '　·　合成示例' : ''}</b><span>${h(shownTime)}　 ·　 ${report.source === 'kimi' ? 'Kimi 复核' : '本地分析'}</span></header>
<section><h1><strong>${h(label)}</strong>${h(bugcheck.name)}</h1>
<small>${bugcheck.parameters.map((arg, i) => 'Arg ' + (i + 1) + '　' + h(arg)).join('　　 ')}</small><p>${h(report.summary)}</p>
<small>${h(report.symbolHealth.summary)}</small></section>
<section><h2>主要线索　 /　 置信度${confidence[rootCause.confidence]}</h2><h3>${h(rootCause.title)}</h3>
<p>${h(rootCause.explanation)}</p>${refs(rootCause.evidenceIds)}</section>
${report.hypotheses.map(item => `<section><small>${status[item.status]} · 置信度${confidence[item.confidence]}</small>
<h3>${h(item.title)}</h3><p>${h(item.rationale)}</p>${refs(item.evidenceIds)}</section>`).join('')}
${section('相关因素', report.contributingFactors)}${section('下一步核查', report.remediation)}${section('尚未确认', report.uncertainties)}
<h2 id="sources">调试证据　 /　 ${report.evidence.length} 条</h2>${sources}
<footer>Kernel Dump Agent ${h(report.analyzerVersion)}　 ·　 已按规则过滤常见标识，分享前请复查业务名称与上下文。</footer>
</main></body></html>`
}
