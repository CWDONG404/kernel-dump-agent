import type { ReportV1 } from '../shared/contracts'
import { aiNote, offsetLabel } from '../shared/brief'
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
  const { brief, joint } = report
  const title = report.fromHtml ? 'HTML 证据重读 · 未读取原始转储' : joint ? 'AI 联合诊断' : report.source === 'kimi' ? '本地诊断与补充意见' : '本地诊断'
  const line = (text:string,ids:string[]) => `<li>${h(text)}　${refs(ids)}</li>`
  const primary = brief ? `<section class="primary"><small>${h(label)}　·　${h(bugcheck.name)}</small>
    <h1>${h(brief.cause.replace(/。$/,''))}</h1>
    <div class="subject"><div><small>${['none','system','conflict'].includes(brief.basis)?'驱动定位':'优先排查'}</small><strong>${h(brief.subject)}</strong></div>
${brief.offset ? `<div><small>${offsetLabel(brief.basis)}</small><code>+${h(brief.offset)}</code></div>` : ''}
    <div><small>定位可信度</small><b>${confidence[brief.confidence]}</b></div></div>
    ${joint ? `<div class="ai"><b>AI 联合诊断　 ·　 ${h(aiNote(report))}</b>
    ${joint.focus?'<p>'+h(joint.focus)+'</p>':''}<h3>怎么复测</h3><p>${h(joint.next)}</p>
    <h3>如何区分</h3><p>${h(joint.insight)}</p></div>` : report.source==='local' ? `<p class="mode">${h(aiNote(report))}</p>` : ''}
    <h2>本机核实的依据</h2><ul>${brief.reasons.map(r=>line(r.text,r.evidenceIds)).join('')}</ul>
    <p class="limit">${h(brief.limit)}</p>
    <div class="todo"><b>${joint?'本地复测建议':'下一步'}</b>${h(brief.next)}
    ${brief.followUp?'<p><b>交给开发核对</b>'+h(brief.followUp)+'</p>':''}</div>
  </section>` : ''
  const opinion = joint ? `<section><h2>AI 使用的证据</h2>
    <ol>${joint.rounds.map(r=>line(r.question+'　'+r.result+(r.features?.length?'　发送特征　'+r.features.join('，'):''),r.evidenceIds)).join('')}</ol></section>` : ''
  const shownTime = report.generatedAt.replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC')
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>蓝屏诊断 · ${h(label)}</title>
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
.primary h1{font:650 clamp(21px,3.3vw,30px)/1.5 "Segoe UI","Microsoft YaHei UI",sans-serif;letter-spacing:0;margin:9px 0}
.subject{display:flex;flex-wrap:wrap;gap:18px 48px;padding:16px 0 22px}.subject strong,.subject code{font:600 22px/1.5 Consolas,"Microsoft YaHei UI",monospace;color:#08685b}.subject b{font-size:20px}.subject small{display:block;font:14px/1.65 "Microsoft YaHei UI",sans-serif}
.todo{background:#edf7f2;padding:15px 18px;border-left:3px solid #087668;margin:16px 0 4px}.todo b{color:#09675c;margin-right:14px}
.ai{margin:22px 0 18px;padding:20px 22px;background:#eef4ff;border-left:3px solid #365b9a;border-radius:4px 12px 12px 4px}
.ai b,.ai h3{color:#284a83}.ai h3{font-size:14px;margin:12px 0 0}.ai p{margin:6px 0}.mode{color:#536473;font-size:14px}
.limit{color:#536473;margin:10px 0 12px}details{margin:14px 0 24px}summary{cursor:pointer;font-weight:600;color:#32605b}
#sources{margin-top:22px}article{scroll-margin-top:16px}h2{letter-spacing:.02em}
@media print{pre{white-space:pre-wrap;overflow:visible;background:#fff;color:#13292d;overflow-wrap:anywhere}body{background:white}main{padding:0;margin:0}article a{display:none}h2,h3,small{break-after:avoid}#sources{break-before:page}}
</style></head><body><main id="top">
<header><b>Kernel Dump Agent Pro　 /　 蓝屏诊断${report.synthetic ? '　·　合成示例' : ''}</b><span>${h(shownTime)}　 ·　 ${title}</span></header>
${primary}${opinion}
<details${brief?'':' open'}><summary>停止码参数与符号状态</summary>
<section><h1><strong>${h(label)}</strong>${h(bugcheck.name)}</h1>
<small>${bugcheck.parameters.map((arg, i) => 'Arg ' + (i + 1) + ' ' + h(labels[i] ?? '') + '　' + h(arg)).join('　　 ')}</small><p>${h(report.summary)}</p>
<small>${h(report.symbolHealth.summary)}</small></section></details>
<details${report.source==='kimi' && !joint ? ' open' : ''}><summary>${review?'手动复核意见和读取记录':'更多技术细节'}</summary>
<section><h2>主要线索　 /　 置信度${confidence[rootCause.confidence]}</h2><h3>${h(rootCause.title)}</h3>
<p>${h(rootCause.explanation)}</p>${refs(rootCause.evidenceIds)}</section>
${trace}
${report.hypotheses.filter(item => report.source !== 'local' || (item.title !== rootCause.title && item.title !== '证据不足，暂不归因')).map(item => `<section><small>${status[item.status]} · 置信度${confidence[item.confidence]}</small>
<h3>${h(item.title)}</h3><p>${h(item.rationale)}</p>${refs(item.evidenceIds)}</section>`).join('')}
${section('相关因素', report.contributingFactors)}${section('下一步核查', report.remediation)}${section('尚未确认', report.uncertainties)}
</details>
<h2 id="sources">调试证据　 /　 全部 ${report.evidence.length} 条</h2>${sources}
<footer>Kernel Dump Agent Pro ${h(report.analyzerVersion)}　 ·　 已按规则过滤常见标识，分享前请复查业务名称与上下文。</footer>
</main></body></html>`
}
