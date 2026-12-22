import { useEffect, useRef, useState } from 'react'
import {
  Activity, ArrowUpRight, BookOpenCheck, Check, ChevronLeft, ChevronRight, CircleAlert,
  CircleCheck, ClipboardCopy, Clock3, Eye, EyeOff, FileSearch, Layers3, ListChecks,
  ListTree, LoaderCircle, ScanLine, Search, ShieldCheck, SquareTerminal, TriangleAlert
} from 'lucide-react'
import type { Evidence, ReportV1, SessionSummary } from '../../shared/contracts'
import { api, categories, describeError, isActive, stamp, states, stopCode, type Pane } from './ui'

const confidence = { low: '低', medium: '中', high: '高' }
const status = { candidate: '待核实', supported: '有支持证据', rejected: '已排除' }
const symbols = { healthy: '符号正常', partial: '部分符号缺失', unavailable: '符号未确认' }
const seq = (id: string) => id.replace(/^ev-0*/i, '').padStart(2, '0')
type Lookup = { selected: string; pick: (id: string) => void }

function References({ ids, selected, pick }: Lookup & { ids: string[] }) {
  return <span className="refs">
    {ids.map((id, index) => <button key={id + index} className={id === selected ? 'ref chosen' : 'ref'}
      type="button" data-ref={id} title={'定位证据 ' + id} aria-label={'查看证据 ' + id}
      aria-pressed={id === selected} onClick={() => pick(id)}>{seq(id)}</button>)}
  </span>
}

function Report({ report, ...lookup }: Lookup & { report: ReportV1 }) {
  const { bugcheck, rootCause, symbolHealth, hypotheses, uncertainties, remediation, apiUsage } = report
  const sym = report.evidence.find(e => e.category === 'symbols' && e.command !== '.sympath')
  const SymbolIcon = symbolHealth.status === 'healthy' ? CircleCheck : TriangleAlert
  return <article className="diagnosis scroll" aria-label="诊断概览">
    <header className="stop">
      <div className="stop-context">
        <span className="overline"><ScanLine size={16}/> 停止码</span>
        <button className={'text-status ' + (symbolHealth.status === 'healthy' ? 'good' : 'amber')}
          title={symbolHealth.summary} disabled={!sym} onClick={() => sym && lookup.pick(sym.id)}>
          <SymbolIcon size={14}/>{symbols[symbolHealth.status]}{sym && <ChevronRight size={13}/>}
        </button>
      </div>
      <h1><strong>{stopCode(bugcheck.code)}</strong><span>{bugcheck.name}</span></h1>
      <p className="lead">{report.summary}</p>
      {bugcheck.parameters.length > 0 && <dl className="args">
        {bugcheck.parameters.map((value, i) => <div key={i}>
          <dt>Arg {i + 1}</dt><dd title={value}>{value}</dd>
        </div>)}
      </dl>}
    </header>
    <section className="finding">
      <h2><FileSearch/>主要线索</h2>
      <div className="finding-name"><h3>{rootCause.title}</h3>
        <span className="confidence" title="证据支持的程度，不代表统计概率">
          <span className={'bars ' + rootCause.confidence} aria-hidden><i/><i/><i/></span>
          置信度{confidence[rootCause.confidence]}</span>
      </div>
      <p>{rootCause.explanation}</p>
      {!!rootCause.evidenceIds.length && <div className="source-line">关联证据
        <References ids={rootCause.evidenceIds} {...lookup}/></div>}
    </section>
    {hypotheses.length > 0 && <section className="hypotheses">
      <h2><ListTree/>候选原因</h2>
      {hypotheses.map((item, i) => <div className="hypothesis" key={item.id + i}>
        <div className="hypothesis-head">
          <span className={'outcome ' + item.status}>{status[item.status]}</span>
          <h3>{item.title}</h3>
          <References ids={item.evidenceIds} {...lookup}/>
        </div>
        <p>{item.rationale}</p>
      </div>)}
    </section>}
    {!!report.contributingFactors.length && <section>
      <h2><Layers3/>相关因素</h2>
      <ul>{report.contributingFactors.map((line, i) => <li key={i}>{line}</li>)}</ul>
    </section>}
    {remediation.length > 0 && <section className="next">
      <h2><ListChecks/>下一步核查</h2>
      <ol>{remediation.map((line, i) => <li key={i}>{line}</li>)}</ol>
    </section>}
    {uncertainties.length > 0 && <section>
      <h2><CircleAlert/>仍需确认</h2>
      <ul>{uncertainties.map((line, i) => <li key={i}>{line}</li>)}</ul>
    </section>}
    {apiUsage && <footer>复核模型 {apiUsage.model} {apiUsage.totalTokens != null && ' · ' + apiUsage.totalTokens.toLocaleString() + ' tokens'}</footer>}
  </article>
}

function DebugText({ text }: { text: string }) {
  const lines = text.split(/\r?\n/)
  if (lines.length > 1200 || text.length > 100_000) return <pre className="long-text">{text}</pre>
  return <pre className="debug-text">{lines.map((line, i) =>
    <span className="code-row" key={i}><span className="code-num" aria-hidden>{i + 1}</span>
      <span className="code-line">{line.split(/(\[ADDR_\d+\]|[\w.-]+\.sys\b|0x[\da-f]+|[a-z0-9_]+![\w.$?@]+|\b[A-Z]+(?:_[A-Z]+){2,}\b)/gi)
        .map((part, j) => j % 2 === 0 ? part : <span key={j} className={
          part.startsWith('[') || part.startsWith('0x') ? 'address' : 'symbol'
        }>{part}</span>) || ' '}</span></span>)}</pre>
}

function Inspector({ item, session, pick, full, expand }: {
  item: Evidence; session: SessionSummary; pick: (id: string) => void; full: boolean; expand: () => void
}) {
  const [original, setOriginal] = useState<string>()
  const [notice, setNotice] = useState('')
  const [reading, setReading] = useState(false)
  const raw = original !== undefined
  const value = raw ? original : item.redactedContent
  const index = session.evidence.indexOf(item)
  const matches = session.hypotheses.filter(h => h.evidenceIds.includes(item.id))
  const messageTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(messageTimer.current), [])
  async function toggle() {
    if (raw) { setOriginal(undefined); setNotice(''); return }
    setReading(true)
    try { setOriginal(await api.getEvidenceText(session.id, item.id)); setNotice('') }
    catch (error) { setNotice(describeError(error)) }
    finally { setReading(false) }
  }
  async function copy() {
    window.clearTimeout(messageTimer.current)
    try { await navigator.clipboard.writeText(value); setNotice('已复制') }
    catch { setNotice('复制失败，请手动选择文本。') }
    messageTimer.current = window.setTimeout(() => setNotice(''), 2200)
  }
  return <section className={'inspector' + (full ? ' full' : '')} aria-label="证据详情">
    <header className="inspector-title">
      <span className="overline"><SquareTerminal size={16}/>证据详情</span>
      <div className="stepper">
        <span>{index + 1} / {session.evidence.length}</span>
        <button className="icon" title="上一条证据" aria-label="上一条证据" disabled={index < 1}
          onClick={() => pick(session.evidence[index - 1]!.id)}><ChevronLeft/></button>
        <button className="icon" title="下一条证据" aria-label="下一条证据" disabled={index === session.evidence.length - 1}
          onClick={() => pick(session.evidence[index + 1]!.id)}><ChevronRight/></button>
      </div>
    </header>
    <h3><span className="num">{seq(item.id)}</span>{item.title}</h3>
    <div className={'console' + (raw ? ' raw' : '')}>
      <div className="console-bar">
        <code>{item.command || categories[item.category]}</code>
        <button className="link" title={raw ? '返回脱敏视图' : '仅在本机查看这条原始记录'}
          disabled={reading} onClick={toggle} data-action="raw">
          {raw ? <EyeOff/> : <Eye/>}{raw ? '隐藏原文' : '查看原文'}</button>
        <button className="icon" title={raw ? '复制原文' : '复制脱敏文本'} aria-label="复制当前证据" disabled={!value}
          onClick={copy}>{notice === '已复制' ? <Check/> : <ClipboardCopy/>}</button>
      </div>
      {raw && <div className="raw-warning">原始记录可能包含本机信息，分享前请检查。</div>}
      <div className="terminal scroll" key={raw ? 'raw' : 'clean'}>
        {value ? <DebugText text={value}/> : <span className="dim">命令未返回文本</span>}
      </div>
    </div>
    <div className="inspector-bottom">
      <span className={raw ? 'amber' : 'dim'} role="status"><ShieldCheck size={14}/>
        {notice || (raw ? '仅本机原文' : '已按规则脱敏')}</span>
      {!full && <button className="link" onClick={expand}>全部证据<ArrowUpRight/></button>}
    </div>
    {full && !!matches.length && <div className="mentions"><h4>引用这条证据的判断</h4>
      {matches.map((h, i) => <p key={i}>{h.title}</p>)}</div>}
  </section>
}

function EvidenceList({ items, selected, pick, all }: Lookup & { items: Evidence[]; all: boolean }) {
  const [query, setQuery] = useState('')
  const search = query.toLowerCase().trim()
  const shown = !search ? items : items.filter(item =>
    [item.title, item.id, item.command, item.redactedContent, categories[item.category]]
      .some(value => value?.toLowerCase().includes(search)))
  return <section className={'evidence-list' + (all ? ' full' : '')} aria-label={all ? '全部证据' : '关联证据'}>
    <h2><BookOpenCheck/>{all ? '调试证据' : '关联证据'}<span className="count">{shown.length}</span></h2>
    {all && <label className="filter"><Search/><input type="search" placeholder="搜索命令、模块或脱敏内容" value={query}
      aria-label="搜索证据" onChange={e => setQuery(e.target.value)}/></label>}
    <div className="evidence-rows scroll">
      {shown.map(item => <button key={item.id} className={'evidence-row' + (selected === item.id ? ' selected' : '')}
        onClick={() => pick(item.id)} aria-pressed={selected === item.id} data-evidence={item.id}>
        <span className="num">{seq(item.id)}</span>
        <span className="evidence-label">{item.title}{all && <small>{categories[item.category]} · {stamp(item.createdAt, true)}</small>}</span>
        <code>{item.command}</code>
      </button>)}
      {!shown.length && <p className="dim">{search ? '没有匹配的证据' : '当前没有引用'}</p>}
    </div>
  </section>
}

function Log({ session, reveal }: { session: SessionSummary; reveal: (id: string) => void }) {
  const running = isActive(session.state)
  const atEnd = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  useEffect(() => {
    if (running && follow.current) atEnd.current?.scrollIntoView({ block: 'nearest' })
  }, [running, session.events.length])
  return <article className="timeline scroll" aria-label="分析记录" onScroll={event => {
    const node = event.currentTarget
    follow.current = node.scrollHeight - node.scrollTop - node.clientHeight < 45
  }}>
    <div className="log-header"><h2><Activity/>分析记录</h2>
      <span className="dim"><Clock3 size={14}/>{stamp(session.createdAt)}</span>
    </div>
    <div className="events">{session.events.map(event => <div className={'event ' + event.type.split('.')[0]} key={event.id}>
      <time>{stamp(event.timestamp, true)}</time><span className="bullet"/>
      <p>{event.message}</p>
      {event.evidenceId && session.evidence.some(item => item.id === event.evidenceId) &&
        <button className="link" onClick={() => reveal(event.evidenceId!)}>
          证据 {seq(event.evidenceId)}<ArrowUpRight/></button>}
    </div>)}</div>
    <p className={'log-state ' + (session.state === 'failed' ? 'amber' : '')}>
      {running ? <LoaderCircle className="spin"/> : <Activity/>}{states[session.state]}
    </p>
    {session.error && <p className="warning">{session.error}</p>}
    <div ref={atEnd}/>
  </article>
}

export function ReportView({ session, pane, change }: {
  session: SessionSummary; pane: Pane; change: (pane: Pane) => void
}) {
  const { report, evidence } = session
  const refs = new Set(report ? [...report.rootCause.evidenceIds, ...report.hypotheses.flatMap(h => h.evidenceIds)] : [])
  const related = evidence.filter(item => refs.has(item.id))
  const [chosen, setChosen] = useState('')
  const current = evidence.find(item => item.id === chosen) ??
    related.find(item => item.command === '!analyze -v') ?? related[0] ?? evidence[0]
  const lookup = { selected: current?.id ?? '', pick: setChosen }
  const inspector = (full: boolean) => current && <Inspector item={current} key={session.id + current.id}
    session={session} pick={setChosen} full={full} expand={() => change('evidence')}/>
  if (!report || pane === 'activity') return <Log session={session} reveal={id => { setChosen(id); change('evidence') }}/>
  if (pane === 'evidence') return <div className="all-evidence">
    <EvidenceList items={evidence} {...lookup} all/>
    {inspector(true)}
  </div>
  return <div className="overview-layout">
    <Report report={report} {...lookup}/>
    <aside className="side-evidence">
      <EvidenceList items={related} {...lookup} all={false}/>
      {inspector(false)}
    </aside>
  </div>
}
