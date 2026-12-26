import { createHash } from 'node:crypto'
import type { CaseFile } from '../../../shared/v2/case'
import { project, type References, type ReportOptions, type ReportView, type Tone } from './projection'
import { style } from './style'

export type { ReportOptions } from './projection'

const escape = (value: string | number) => String(value).replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;')
const tag = (value: string, tone: Tone = 'neutral') => '<span class="tag ' + tone + '">' + escape(value) + '</span>'
const small = (value: string) => value ? '<small>' + escape(value) + '</small>' : ''
const caveat = '候选只表示调查优先级和现场角色。故障位置、请求经过或模块共现，均不足以单独确认根因。'
const synthetic = '含合成回放材料，仅供演示和流程验证，不得作为真实故障结论。'
const labNotice = '实读演练 · 合成转储由本机生成，供 DbgEng 读取。模块和故障均为虚构，不可用于真实故障归因。'
const reproduction = '未到达目标路径或结果缺失不能计作通过。单次未复现不足以证明修复有效。'
const noteRisk = '包含人工填写的复测版本、场景及备注，可能带有敏感信息。请在转发前逐项核对。'

function visibility(view: ReportView) {
  const { names, versions, notes } = view.expose
  return [names ? '模块名与别名' : '模块别名', versions ? '含系统与模块版本' : '隐藏系统与模块版本',
    notes ? '含复测原文' : '隐藏复测原文'].join(' · ')
}

function references(group: References) {
  const links = group.ids.map(id => '<a class="ref" href="#' + id + '">' + id + '</a>').join('')
  const warning = group.missing ? tag(group.missing + ' 条无法定位', 'bad') : ''
  return links + warning || small('未附引用')
}

type ReportPair = ReportView['pairs'][number]

/** 原投影 refs 是观察与其他依据的并集，避免同一编号或缺引提示被重复计入。 */
function relatedRefs({ refs, observationRefs }: ReportPair): References {
  const direct = new Set(observationRefs.ids)
  return {
    ids: refs.ids.filter(id => !direct.has(id)),
    missing: Math.max(0, refs.missing - observationRefs.missing)
  }
}

function pairReferences(pair: ReportPair) {
  if (!pair.observation || !pair.observationRefs.ids.length) return references(pair.refs)
  const extra = relatedRefs(pair)
  if (!extra.ids.length && !extra.missing) return references(pair.observationRefs)
  return '<div class="ref-set">观察记录</div>' + references(pair.observationRefs)
    + '<div class="ref-set">相关记录</div>' + references(extra)
}

function leadDetail(view: ReportView) {
  const pair = view.pairs[0]
  if (pair) {
    // 文件重复等判断没有额外观察。仍应展示这一对的依据，不能以首份样本的故障事实代替。
    const group = pair.observation ? pair.observationRefs : pair.refs
    const text = group.ids.length ? pair.observation || pair.text : '缺少可定位的对照记录，请先核对原案件。'
    return escape(pair.name + ' · ' + text) + ' ' + references(group)
  }
  if (view.samples.length > 1) return '尚无跨样本判断，请<a href="#samples">分别核对样本现场</a>。'
  const sample = view.samples[0]
  if (!sample) return '尚无可用于判断的现场记录。'
  const { ids, missing } = sample.refs
  const more = ids.length > 4 ? ' <a href="#sample-1">查看全部 ' + ids.length + ' 条</a>' : ''
  return escape(sample.facts || sample.next) + ' ' + references({ ids: ids.slice(0, 4), missing }) + more
}

interface TableRow { cells: string[]; id?: string }
function table(columns: string[], rows: TableRow[]) {
  const head = columns.map(c => '<th scope="col">' + escape(c) + '</th>').join('')
  const body = rows.map(row => {
    const id = row.id ? ' id="' + escape(row.id) + '"' : ''
    const cells = row.cells.map((html, i) =>
      '<td data-label="' + escape(columns[i] ?? '') + '"><div>' + html + '</div></td>').join('')
    return '<tr' + id + '>' + cells + '</tr>'
  }).join('')
  return '<table><thead><tr>' + head + '</tr></thead><tbody>' + body + '</tbody></table>'
}

function sampleBlock(s: ReportView['samples'][number], index: number) {
  const limits = s.limits.map(note => '<p class="' + (note.warning ? 'note' : 'small') + '">' + escape(note.text)
    + (note.ref ? ' ' + references(note.refs) : '') + '</p>').join('')
  const candidates = s.candidates.length ? table(['候选模块', '现场角色', '依据与限制', '符号状态', '引用'],
    s.candidates.map(c => ({ cells: [
      escape(c.module) + small(c.version), escape(c.role) + '<br>' + tag(c.level, c.tone),
      escape(c.basis), escape(c.symbols), references(c.refs)
    ] }))) : '<p class="small">暂无可列出的候选模块。</p>'
  const changes = s.symbols.length
    ? '<h4>符号复核</h4>' + table(['模块', '复核前', '复核后', '引用'],
      s.symbols.map(m => ({ cells: [escape(m.module), escape(m.before), escape(m.after), references(m.refs)] })))
    : ''
  return `<article class="sample" id="sample-${index + 1}">
    <div class="sample-head">
      <h3>样本 ${escape(s.id)} <span class="mono">${escape(s.stop)}</span><code>${escape(s.name)}</code></h3>
      <div>${tag(s.status)} ${tag(s.level, s.tone)}</div>
    </div>
    ${limits}
    <p class="small">${s.build ? 'Windows Build ' + escape(s.build) + ' · ' : ''}符号代 ${escape(s.epoch)} · ${escape(s.moduleStats)}</p>
    <p>${escape(s.facts)}</p>
    ${s.gaps ? '<p class="note">待核实 · ' + escape(s.gaps) + '</p>' : ''}
    <p class="refs">${references(s.refs)}</p>
    ${candidates}${changes}
    <p class="next"><b>建议复核</b><span>${escape(s.next)}</span></p>
  </article>`
}

function sections(view: ReportView) {
  const list: { id: string; title: string; body: string }[] = []
  if (view.pairs.length) list.push({
    id: 'compare', title: '跨样本判断与反例',
    body: table(['样本', '当前判断', '依据与建议', '引用'], view.pairs.map((p, i) => ({
      id: 'pair-' + (i + 1),
      cells: [escape(p.name), tag(p.result, p.tone),
        escape(p.text) + small([p.conflicts ? '记录差异 ' + p.conflicts + ' 项' : '',
          p.missing ? '待补 ' + p.missing + ' 项' : ''].filter(Boolean).join(' · ')), pairReferences(p)]
    })))
  })
  list.push({
    id: 'samples', title: '样本现场与候选模块',
    body: view.samples.length ? '<p class="small">' + caveat + '同一模块名沿用同一别名，名称相同无法证明映像一致。</p>'
      + view.samples.map(sampleBlock).join('') : '<p>尚无可报告的样本。</p>'
  })
  if (view.versions.length) list.push({
    id: 'versions', title: '判断版本',
    body: table(['版本', '样本判断', '跨样本关系', '引用'], view.versions.map(v => ({
      cells: ['v' + escape(v.version), escape(v.findings || '—'), escape(v.pairs || '—'), references(v.refs)]
    })))
  })
  if (view.turns.length) list.push({
    id: 'turns', title: '调查轮次',
    body: table(['轮次', '范围', '方法', '判断版本', '动作数', '受质疑假设', '引用'], view.turns.map((turn, index) => ({
      cells: [String(index + 1), escape(turn.target), escape(turn.method), escape(turn.span),
        escape(turn.actions), String(turn.challenged), references(turn.refs)]
    })))
  })
  list.push({
    id: 'experiments', title: '对照复测',
    body: view.experiments.length ? table(['范围', '次数', '记录结果', ...(view.expose.notes ? ['人工记录'] : []), '引用'],
      view.experiments.map(e => ({
        cells: [escape(e.target), escape(e.runs), tag(e.outcome, e.tone),
          ...(view.expose.notes ? [escape(e.notes || '—')] : []), references(e.refs)]
      }))) + '<p class="small">' + reproduction + '</p>'
      : '<p>尚无复测记录。建议固定触发条件和验证路径，分组记录基线与变更后的结果。</p>'
  })
  list.push({
    id: 'evidence', title: '证据索引',
    body: '<p class="small">点击编号可定位本报告内的记录。' +
      (view.handoffId ? '核对原文时，请先按交接号查找本机案件，再核对样本和证据编号。' : '请在原案件中核对样本和证据编号。') +
      '范围完整仅针对该次查询。</p>'
      + (view.evidence.length
        ? table(['编号', '范围', '来源', '环节', '覆盖情况', '符号代', '替代的记录'], view.evidence.map(e => ({
          id: e.linked ? e.id : undefined,
          cells: [escape(e.id) + (e.linked ? '' : small('编号异常')), escape(e.scope), escape(e.source),
            escape(e.operation), tag(e.coverage, e.tone), escape(e.epoch),
            e.replaces.ids.length || e.replaces.missing ? references(e.replaces) : '—']
        }))) : '<p>尚无证据记录。</p>')
  })
  return list
}

/** 自包含静态文档。只允许固定样式表，不插入案件 JSON、脚本或外部链接。 */
export function buildReport(file: CaseFile, options?: ReportOptions): string {
  const view = project(file, options)
  const parts = sections(view)
  const nav = parts.map(p => '<a href="#' + p.id + '">' + p.title + '</a>').join('')
  const body = parts.map((p, i) => '<section id="' + p.id + '"><div class="section-heading"><span class="index">'
    + String(i + 1).padStart(2, '0') + '</span><h2>' + p.title + '</h2></div>' + p.body + '</section>').join('')
  const metrics = [['样本', view.samples.length], ['证据记录', view.evidence.length],
    ['覆盖不完整', view.incomplete], ['复测组', view.experiments.length]]
    .map(([name, n]) => '<div><dt>' + name + '</dt><dd><b>' + n + '</b></dd></div>').join('')
  const alerts = [view.lab ? labNotice : '', view.replay ? synthetic : '', view.expose.notes ? noteRisk : ''].filter(Boolean)
    .map(s => '<p class="callout warning">' + s + '</p>').join('')
  const detail = leadDetail(view)
  const digest = createHash('sha256').update(style).digest('base64')
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'sha256-${digest}'; script-src 'none'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'">
<meta name="referrer" content="no-referrer">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="format-detection" content="telephone=no,address=no,email=no">
<title>${view.lab ? '实读演练 · 合成转储 · ' : view.replay ? '合成回放 · ' : ''}${view.subject}报告</title>
<style>${style}</style>
</head>
<body>
<main id="top">
  <header><div class="brand"><span class="mark" aria-hidden="true"></span>Kernel Dump Agent</div>
    <span class="small">离线报告 · ${view.version === '—' ? '尚无判断' : '判断 v' + view.version}${view.handoffId
      ? ' · 交接号 <span class="mono">' + escape(view.handoffId) + '</span>' : ''}</span></header>
  <h1>${view.subject}报告</h1>
  <p class="muted">${visibility(view)}</p>
  ${alerts}
  <div class="callout"><strong>${escape(view.headline)}</strong><p>${detail}</p></div>
  <dl class="metrics">${metrics}</dl>
  <nav aria-label="报告目录">${nav}</nav>
  ${body}
  <footer><span>Kernel Dump Agent · 未附转储、会话原文和模型配置。</span><a href="#top">返回顶部 ↑</a></footer>
</main>
</body>
</html>`
}

function cite(refs: References) {
  const ids = refs.ids.join(' ')
  return (ids ? ' [' + ids + ']' : '') + (refs.missing ? ' [引用缺失]' : '')
}

/** 供缺陷系统使用的纯文本摘录，与 HTML 共用相同投影与别名。 */
export function bugSummary(file: CaseFile, options?: ReportOptions): string {
  const view = project(file, options)
  const header = [
    view.lab ? '【实读演练】本机生成的合成转储，模块和故障均为虚构，不可用于真实故障归因。' : '',
    view.replay ? '【合成回放】' + synthetic : '',
    view.subject + (view.version === '—' ? '' : ' v' + view.version) + ' · ' + view.headline,
    view.handoffId ? '交接号 ' + view.handoffId : '',
    visibility(view), view.expose.notes ? noteRisk : ''
  ]
  const sections = [header.filter(Boolean).join('\n')]
  const [primary, ...others] = view.pairs
  const pairLine = (p: ReportView['pairs'][number]) => p.name + ' · ' + p.result + '。' + p.text + cite(p.refs)
  // 沿用离线报告的投影与顺序。直接观测和其余支持记录分开就近引用，避免在摘要中重复整组编号。
  if (primary) {
    const { name, result, observation, observationRefs, text } = primary
    if (observation && observationRefs.ids.length && text.startsWith(observation)) {
      sections.push(name + ' · ' + result + '。' + observation + cite(observationRefs)
        + '\n' + text.slice(observation.length) + cite(relatedRefs(primary)))
    } else sections.push(pairLine(primary))
  }
  for (const s of view.samples) {
    const lines = []
    const lead = s.candidates[0]
    lines.push('样本 ' + s.id + ' · ' + [s.stop, s.name, s.build ? 'Build ' + s.build : '', s.level].filter(Boolean).join(' · ')
      + cite(s.refs))
    for (const note of s.limits) lines.push(note.text + cite(note.refs))
    if (s.facts || s.gaps) lines.push(s.facts + s.gaps)
    if (lead) lines.push('优先核对 ' + [lead.module, lead.version, lead.role, lead.symbols].filter(Boolean).join(' · ')
      + '。' + lead.basis + cite(lead.refs))
    lines.push('建议复核 · ' + s.next)
    sections.push(lines.join('\n'))
  }
  sections.push(...others.map(pairLine))
  const trials = []
  for (const e of view.experiments) trials.push('复测 ' + e.target + ' · ' + e.runs + ' 次 · ' + e.outcome
    + (e.notes ? ' · ' + e.notes.replaceAll('<', '＜').replaceAll('>', '＞') : '') + cite(e.refs))
  trials.push(view.experiments.length ? reproduction : '尚无复测记录。', caveat)
  sections.push(trials.join('\n'))
  return sections.join('\n\n')
}
