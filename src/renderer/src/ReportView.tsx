import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  Activity, ArrowLeft, ArrowRight, ArrowUpRight, BookOpenCheck, Check, ChevronLeft, ChevronRight,
  CircleAlert, CircleCheck, ClipboardCopy, Cloud, Clock3, Eye, EyeOff, FileSearch, FolderOpen, Layers3,
  ListChecks, ListTree, LoaderCircle, ScanLine, Search, ShieldCheck, SquareTerminal, TriangleAlert, X
} from 'lucide-react'
import type { Evidence, ReportV1, SessionSummary } from '../../shared/contracts'
import { aiNote, issueSummary, offsetLabel } from '../../shared/brief'
import { argumentLabels } from '../../shared/bugcheck'
import { api, categories, describeError, isActive, seq, stamp, states, stopCode, type Pane } from './ui'
import { Trace } from './ReviewTrace'
import { locateEvidence, type Hit } from './evidence-match'

const confidence = { low: '低', medium: '中', high: '高' }
const status = { candidate: '待核实', supported: '有支持证据', rejected: '已排除' }
const symbols = { healthy: '符号正常', partial: '部分符号缺失', unavailable: '符号未确认' }
type Lookup = { selected: string; pick: (id: string, needle?: string) => void }

function References({ ids, selected, pick }: Lookup & { ids: string[] }) {
  return <span className="refs">
    {[...new Set(ids)].map(id => <button key={id} className={id === selected ? 'ref chosen' : 'ref'}
      type="button" data-ref={id} title={'定位证据 ' + seq(id)} aria-label={'查看证据 ' + seq(id)}
      aria-pressed={id === selected} onClick={() => pick(id)}>{seq(id)}</button>)}
  </span>
}

type OverviewActions = { session:SessionSummary; busy:boolean; diagnose:()=>void }
function Overview({report, pick, selected, session, busy, diagnose}:Lookup & OverviewActions & {report:ReportV1}) {
  const {brief, joint, evidence, symbolHealth, bugcheck, review} = report
  const [copied, setCopied] = useState<'ok'|'manual'>()
  useEffect(()=>{
    if(copied!=='ok')return
    const t=window.setTimeout(()=>setCopied(undefined),2300)
    return ()=>window.clearTimeout(t)
  },[copied])
  if(!brief)return null
  const sym = evidence.find(e=>e.command==='KernelSymbols') ?? evidence.find(e=>e.category==='symbols' && e.command!=='.sympath')
  const stop = evidence.find(e=>e.category==='bugcheck')
  const copy = async () => {
    try { await navigator.clipboard.writeText(issueSummary(report));setCopied('ok') }
    catch { setCopied('manual') }
  }
  const located = ['mapped','trap','power','pool','automatic'].includes(brief.basis)
  const onlyLocal = report.source==='local' && !report.synthetic && !report.fromHtml && session.report?.source==='local'
  const pending = isActive(session.state) && report.aiOutcome==='pending'
  const explain = (reason:typeof brief.reasons[number],i:number) => <li key={i}>
    <p>{reason.text}</p><References ids={reason.evidenceIds} selected={selected} pick={pointTo}/>
  </li>
  const pointTo = (id:string) => {
    const item=evidence.find(e=>e.id===id)
    if (!item || !located) return pick(id)
    const module=brief.subject.replace(/\.(?:sys|exe|dll)$/i,'')
    const target=item.category==='modules' ? (item.redactedContent.includes(brief.subject)?brief.subject:module) :
      item.category==='stack' ? (brief.offset && item.redactedContent.includes('+'+brief.offset)?'+'+brief.offset:module) :
      ['FaultContext','PowerRequest'].includes(item.command??'') ? brief.subject : undefined
    pick(id,target)
  }
  return <article className="brief scroll" aria-label="蓝屏诊断结果">
    <div className="brief-page">
      <header className="brief-head">
        <div className="case-heading">
          <button className="stop-badge" title="查看原始停止码和参数" onClick={()=>stop && pick(stop.id)} disabled={!stop}>
            <ScanLine/>{stopCode(bugcheck.code)}</button>
          <span>{report.fromHtml?'依据导出记录 · 未读取原始转储':bugcheck.name==='UNKNOWN_BUGCHECK'?'Windows 内核停止错误':bugcheck.name}</span>
        </div>
        <button className="secondary copy-brief" data-action="copy-brief" onClick={copy}>
          {copied==='ok'?<Check/>:<ClipboardCopy/>}<span aria-live="polite">{copied==='ok'?'已复制摘要':'复制缺陷摘要'}</span></button>
      </header>
      {copied==='manual' && <label className="copy-manual">请选中以下内容复制
        <textarea readOnly autoFocus onFocus={e=>e.target.select()} value={issueSummary(report)}/></label>}
      <h1>{brief.cause.replace(/。$/,'')}</h1>
      <div className="brief-grid">
        <div className="brief-evidence">
          <section className={'suspect'+(!located?' missing':'')}>
            <div>
              <span className="suspect-label">{located?'优先排查':'驱动定位'}</span>
              <div className="finding-name"><h3>{brief.subject}</h3></div>
            </div>
            {brief.offset && <div><span className="suspect-label">{offsetLabel(brief.basis)}</span><code>+{brief.offset}</code></div>}
            <div className="strength" title="可信度反映故障位置的证据强弱，不能直接据此定责">
              <span className="suspect-label">定位可信度</span>
              <strong><span className={'bars '+brief.confidence} aria-hidden><i/><i/><i/></span>{confidence[brief.confidence]}</strong>
            </div>
          </section>
          <section className="basis">
            <h2><FileSearch/>{located?'为什么先查它':'已确认的事实'}</h2>
            <ol>{brief.reasons.slice(0,3).map(explain)}</ol>
            {brief.reasons.length>3 && <details className="proof-more"><summary>另有 {brief.reasons.length-3} 条定位依据</summary>
              <ol>{brief.reasons.slice(3).map(explain)}</ol></details>}
            <p className="limit-line">{brief.limit}</p>
          </section>
        </div>
        <aside className="next-panel">
          {joint ? <section className="next-check joint-result">
            <h2><Cloud/>AI 判断<span>{aiNote(report)}</span></h2>
            {joint.focus && <p className="focus">{joint.focus}</p>}
            <h3>怎么复测</h3><p>{joint.next}</p>
            <h3>如何区分</h3><p>{joint.insight}</p>
            <details className="joint-trace">
              <summary>查看 AI 用到的匿名特征</summary>
              <p>模型只收到类别和匹配结果。以下编号可回到本机核查原始依据。</p>
              {joint.rounds.map((turn,i)=><section key={i} className="added-proof">
                <h3>第 {i+1} 轮 · {turn.question}</h3>
                {turn.features && <ul className="sent-features">{turn.features.map(s=><li key={s}>{s}</li>)}</ul>}
                <p>{turn.result} <References ids={turn.evidenceIds} selected={selected} pick={pointTo}/></p>
              </section>)}
            </details>
          </section> : <>
            {onlyLocal && !isActive(session.state) && <section className="ai-absent">
              <h2><Cloud/>{['failed','cancelled','interrupted'].includes(report.aiOutcome??'')?'AI 未完成':'仅本地诊断'}</h2>
              <p>{aiNote(report)}{report.refreshed?'。已用新版规则重新核对本地证据。':''}</p>
              {report.aiOutcome!=='unavailable' && <button data-action="diagnose-saved" className="secondary"
                disabled={busy} onClick={diagnose}>用 AI 诊断这份记录<ArrowRight/></button>}
            </section>}
            {pending && <section className="ai-absent pending" role="status">
              <h2><LoaderCircle className="spin"/>{session.state==='local_scanning'?'正在核实调用路径':'AI 正在诊断'}</h2>
              <p>先看已核实的本地结果。AI 的排查重点和对照方法会自动出现在这里。</p>
            </section>}
            <section className="next-check">
              <h2><ArrowRight/>{pending?'本地初步建议':'下一步'}</h2>
              <p>{brief.next}</p>
            </section>
          </>}
          {brief.followUp && <section className="hand-off"><h2><ClipboardCopy/>交给开发核对</h2>
            <p>{brief.followUp}</p>
          </section>}
          {!joint && !brief.followUp && <section className="hand-off"><h2><ClipboardCopy/>提交缺陷时</h2>
            <p>复制摘要，补上复现操作、发生频率和{located?'驱动版本':'系统版本'}。摘要不包含文件路径和原始地址。</p>
          </section>}
        </aside>
      </div>
      {review && <section className="supplement">
        <h2><BookOpenCheck/>手动补充分析</h2>
        <p>{report.summary}</p><p>{report.rootCause.explanation}</p>
        <References ids={report.rootCause.evidenceIds} selected={selected} pick={pick}/>
        <Trace items={evidence} trace={review} pick={pick}/>
      </section>}
      <div className="proof-foot">
        <button className="text-status" disabled={!sym} title={symbolHealth.summary} onClick={()=>sym && pick(sym.id)}>
          <ShieldCheck/>{report.fromHtml?'查看原报告的符号状态':symbolHealth.status==='healthy'?'已匹配内核符号':brief.basis==='mapped' && brief.offset?'已按模块偏移定位，无需手动配置符号':'已自动检查符号，部分函数名不可用'}<ChevronRight/>
        </button>
        <button className="link" onClick={()=>pick(stop?.id ?? evidence[0]?.id ?? '')}>查看全部 {evidence.length} 条证据<ArrowUpRight/></button>
      </div>
      <details className="technical">
        <summary>查看停止码参数、符号状态和技术细节</summary>
        <Report report={report} jump={pick} selected={selected} pick={pick}/>
      </details>
    </div>
  </article>
}

function Report({ report, jump, ...lookup }: Lookup & { report: ReportV1; jump: (id: string) => void }) {
  const { bugcheck, rootCause, symbolHealth, uncertainties, remediation, apiUsage, evidence } = report
  const sym = evidence.find(e => e.category === 'symbols' && e.command !== '.sympath')
  const SymbolIcon = symbolHealth.status === 'healthy' ? CircleCheck : TriangleAlert
  const labels = argumentLabels(bugcheck.code, bugcheck.parameters[0])
  const extension = uncertainties.find(s => s.startsWith('自动分析扩展不可用'))
  const otherLimits = uncertainties.filter(s => s !== extension)
  const hypotheses = report.hypotheses.filter(h => report.source !== 'local' ||
    (h.title !== '证据不足，暂不归因' && h.title !== rootCause.title))
  const next = remediation[0]
  const target = evidence.find(e => rootCause.evidenceIds.includes(e.id) && e.command === '!poaction')
    ?? evidence.find(e => rootCause.evidenceIds.includes(e.id) && e.category !== 'bugcheck')
    ?? evidence.find(e => rootCause.evidenceIds.includes(e.id))
  return <article className="diagnosis scroll" aria-label="诊断概览">
    <header className="stop">
      <div className="stop-context">
        <span className="overline"><ScanLine/>停止码</span>
        <button className={'text-status ' + (symbolHealth.status === 'healthy' ? 'good' : 'amber')}
          title={symbolHealth.summary} disabled={!sym} onClick={() => sym && lookup.pick(sym.id)}>
          <SymbolIcon/>{symbols[symbolHealth.status]}{sym && <ChevronRight/>}
        </button>
      </div>
      <h1><strong>{stopCode(bugcheck.code)}</strong><span>{bugcheck.name}</span></h1>
      <p className="lead">{report.summary}</p>
      {!!bugcheck.parameters.length && <dl className="args">
        {bugcheck.parameters.map((value, i) => {
          const matches = value.startsWith('[ADDR_') ? evidence.filter(e => e.redactedContent.includes(value)) : []
          const target = matches.find(e => e.category !== 'bugcheck' && e.id !== lookup.selected) ??
            matches.find(e => e.id !== lookup.selected) ?? matches[0]
          return <div key={i} className={matches.length > 1 ? 'linked-arg' : ''}>
            <dt><code>Arg {i + 1}</code>{labels[i] && <span>{labels[i]}</span>}</dt>
            <dd>{matches.length > 1 && target ? <button onClick={() => lookup.pick(target.id, value)}
              title={'查看同地址的证据 ' + seq(target.id)}>{value}<ArrowUpRight/></button> : <span title={value}>{value}</span>}</dd>
          </div>
        })}
      </dl>}
      {extension && <p className="scope-alert"><TriangleAlert/>{extension}</p>}
    </header>
    {report.review && <Trace items={evidence} trace={report.review} pick={lookup.pick}/>}
    <section className="finding">
      <div className="section-line">
        <h2><FileSearch/>{report.source === 'kimi' ? '复核意见' : '主要线索'}</h2>
        <References ids={rootCause.evidenceIds} {...lookup}/>
      </div>
      <div className="finding-name"><h3>{rootCause.title}</h3>
        <span className="confidence" title="证据支持的程度，不代表统计概率">
          <span className={'bars ' + rootCause.confidence} aria-hidden><i/><i/><i/></span>
          {confidence[rootCause.confidence]}置信度</span>
      </div>
      <p>{rootCause.explanation}</p>
      {next && <div className="next-action"><ArrowRight/><div><strong>先查这一项</strong>{next}</div>
        {target && report.source === 'local' &&
          <button className="link jump" onClick={() => jump(target.id)}>核对 {seq(target.id)}<ArrowUpRight/></button>}</div>}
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
    {remediation.length > 1 && <section className="next">
      <h2><ListChecks/>后续核查</h2>
      <ul>{remediation.slice(1).map((line, i) => <li key={i}>{line}</li>)}</ul>
    </section>}
    {otherLimits.length > 0 && <section>
      <h2><CircleAlert/>仍需确认</h2>
      <ul>{otherLimits.map((line, i) => <li key={i}>{line}</li>)}</ul>
    </section>}
    {apiUsage && <footer>复核模型 {apiUsage.model} {apiUsage.totalTokens != null && ' · ' + apiUsage.totalTokens.toLocaleString() + ' tokens'}</footer>}
  </article>
}

function DebugText({ text, focus }: { text: string; focus: Set<string> }) {
  const lines = text.split(/\r?\n/)
  if (lines.length > 1200 || text.length > 100_000) return <pre className="long-text">{text}</pre>
  const paint = (line: string) => line.split(/(\[ADDR_\d+\]|[\w.-]+\.sys\b|0x[\da-f]+|[a-z0-9_]+![\w.$?@]+|\b[A-Z]+(?:_[A-Z]+){2,}\b)/gi)
    .map((part, j) => j % 2 === 0 ? part : <span key={j} className={
      focus.has(part) ? 'matched' : part.startsWith('[') || part.startsWith('0x') ? 'address' : 'symbol'
    }>{part}</span>)
  // 只压缩能完整识别的脱敏 IRP 表格列间空白，复制始终使用原文本。
  const compact = new Map<number, string>()
  for (let i = 0; i < lines.length - 1; i++) {
    if (!/^\s*IRP\s+PDO\s+Device\s*$/i.test(lines[i]!)) continue
    let j = i + 1
    const rows: string[] = []
    for (; j < lines.length; j++) {
      const row = lines[j]!.match(/^\s*(\[ADDR_\d{3}\])\s+(\[ADDR_\d{3}\])\s+(.+)$/)
      if (!row) break
      rows.push(row[1] + '  ' + row[2] + '  ' + row[3])
    }
    if (!rows.length || /^(\s*(?:\[ADDR_|[0-9a-f]{8}))/i.test(lines[j] ?? '')) continue
    compact.set(i, 'IRP         PDO         Device')
    rows.forEach((row, k) => compact.set(i + 1 + k, row))
  }
  return <pre className="debug-text">{lines.map((line, i) =>
    <span className="code-row" key={i}><span className="code-num" aria-hidden>{i + 1}</span>
      <span className="code-line">{compact.has(i) ? <>
        <span className="wide-line">{paint(line)}</span><span className="compact-line">{paint(compact.get(i)!)}</span>
      </> : paint(line)}</span></span>)}</pre>
}

function MatchedText({ text, hits, active }: { text: string; hits: Hit[]; active: number }) {
  const current = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    const node = current.current
    const box = node?.closest<HTMLElement>('.terminal')
    if (!node || !box) return
    const mark = node.getBoundingClientRect()
    const bounds = box.getBoundingClientRect()
    if (mark.y < bounds.y || mark.bottom > bounds.bottom) box.scrollTop += mark.y - bounds.y - box.clientHeight / 3
    if (mark.x < bounds.x || mark.right > bounds.right) box.scrollLeft += mark.x - bounds.x - 24
  }, [hits, active])
  return <pre className="search-text">{hits.map((hit, index) =>
    <Fragment key={hit.start}>{text.slice(hits[index - 1]?.end ?? 0, hit.start)}
      <mark ref={index === active ? current : undefined} data-active={index === active}>
        {text.slice(hit.start, hit.end)}
      </mark></Fragment>)}{text.slice(hits.at(-1)!.end)}</pre>
}

function Inspector({ item, session, report, items, pick, full, expand, needle }: {
  item: Evidence; session: SessionSummary; report: ReportV1; items: Evidence[]
  pick: (id: string) => void; full: boolean; expand: () => void; needle?: string
}) {
  const [original, setOriginal] = useState<string>()
  const [notice, setNotice] = useState('')
  const [reading, setReading] = useState(false)
  const [armed, setArmed] = useState(false)
  const raw = original !== undefined
  const value = raw ? original : item.redactedContent
  const index = items.indexOf(item)
  const mentions = [report.rootCause, ...report.hypotheses].filter(h => h.evidenceIds.includes(item.id))
  const labels = argumentLabels(report.bugcheck.code, report.bugcheck.parameters[0])
  const paired = report.bugcheck.parameters.map((code, i) => ({ code, i })).filter(({ code }) =>
    code.startsWith('[ADDR_') && item.redactedContent.includes(code))
  const term = raw ? '' : needle?.trim() || (value.length > 3000 ? paired[0]?.code : '') || ''
  const { hits, more } = useMemo(() => locateEvidence(value, term), [value, term])
  const [hit, setHit] = useState(0)
  const active = hits[hit] ? hit : 0
  const advance = (delta: number) => setHit(i => (i + delta + hits.length) % hits.length)
  useEffect(() => {
    if (hits.length < 2) return
    function move(event: KeyboardEvent) {
      if (event.key === 'F3' && !document.querySelector('dialog[open]')) {
        event.preventDefault()
        advance(event.shiftKey ? -1 : 1)
      }
    }
    window.addEventListener('keydown', move)
    return () => window.removeEventListener('keydown', move)
  }, [hits])
  const messageTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(messageTimer.current), [])
  async function toggle() {
    setArmed(false)
    if (raw) { setOriginal(undefined); setNotice(''); return }
    setReading(true)
    try { setOriginal(await api.getEvidenceText(session.id, item.id)); setNotice('') }
    catch (error) { setNotice(describeError(error)) }
    finally { setReading(false) }
  }
  async function copy() {
    window.clearTimeout(messageTimer.current)
    if (raw && !armed) {
      setArmed(true)
      messageTimer.current = window.setTimeout(() => setArmed(false), 4500)
      return
    }
    setArmed(false)
    try { await navigator.clipboard.writeText(value); setNotice(raw ? '已复制原文' : '已复制脱敏文本') }
    catch { setNotice('复制失败，请手动选择文本。') }
    messageTimer.current = window.setTimeout(() => setNotice(''), 2200)
  }
  return <section className={'inspector' + (full ? ' full' : '')} aria-label="证据详情">
    <header className="inspector-title">
      <h3><span className="num">{seq(item.id)}</span>{item.title}</h3>
      <div className="stepper">
        <span>{index + 1} / {items.length}</span>
        <button className="icon" title="上一条证据" aria-label="上一条证据" disabled={index < 1}
          onClick={() => pick(items[index - 1]!.id)}><ChevronLeft/></button>
        <button className="icon" title="下一条证据" aria-label="下一条证据" disabled={index === items.length - 1}
          onClick={() => pick(items[index + 1]!.id)}><ChevronRight/></button>
      </div>
    </header>
    <div className={'console' + (raw ? ' raw' : '')}>
      <div className="console-bar">
        <SquareTerminal/><code title={item.command}>{item.command || categories[item.category]}</code>
        {!report.fromHtml && <button className="link" title={raw ? '返回脱敏视图' : '仅在本机查看这条原始记录'}
          disabled={reading} onClick={toggle} data-action="raw">
          {raw ? <EyeOff/> : <Eye/>}{raw ? '隐藏原文' : '查看原文'}</button>}
        <button className={armed ? 'confirm-copy' : 'icon'} title={raw ? '复制原文' : '复制脱敏文本'}
          aria-label={armed ? '确认复制原文' : '复制当前证据'} disabled={!value || reading}
          onClick={copy}>{armed ? '确认复制原文' : notice.startsWith('已复制') ? <Check/> : <ClipboardCopy/>}</button>
      </div>
      {raw && <div className="raw-warning">原文可能含本机信息。复制前请检查。</div>}
      <div className="terminal scroll" key={raw ? 'raw' : 'clean'} tabIndex={0}>
        {hits.length ? <MatchedText text={value} hits={hits} active={active}/>
          : value ? <DebugText text={value} focus={new Set(paired.map(e => e.code))}/> : <span>命令未返回文本</span>}
      </div>
    </div>
    <div className="inspector-bottom">
      <span className={raw ? 'amber' : 'dim'} role="status"><ShieldCheck/>
        {notice || (report.fromHtml?'来自已导出报告':raw ? '仅本机原文' : '已按规则脱敏')}</span>
      {!!hits.length && <div className="hit-navigation" aria-live="polite">
        <span>行 {hits[active]!.line}</span>
        {hits.length > 1 && <>
          <button className="icon" onClick={() => advance(-1)} title="上一个匹配 (Shift+F3)" aria-label="上一个匹配"><ChevronLeft/></button>
          <code>{active + 1} / {hits.length}{more && '+'}</code>
          <button className="icon" onClick={() => advance(1)} title="下一个匹配 (F3)" aria-label="下一个匹配"><ChevronRight/></button>
        </>}
      </div>}
      <button className="link" onClick={expand}>{full ? <><ArrowLeft/>返回概览</> : <>展开证据<ArrowUpRight/></>}</button>
    </div>
    {!raw && (paired.length > 0 || mentions.length > 0) && <div className="mentions scroll">
      {paired.length > 0 && item.category !== 'bugcheck' && <div className="matching">
        <h4>与停止码参数一致</h4>
        {paired.map(({ code, i }) => <div key={i}><span>Arg {i + 1}　{labels[i]}</span><code>{code}</code></div>)}
      </div>}
      {mentions.length > 0 && <div><h4>引用此处的判断</h4>
        {mentions.map((h, i) => <p key={i}>{h.title}</p>)}</div>}
    </div>}
  </section>
}

function Log({ session, reveal, open, busy }: { open: () => void; busy: boolean; session: SessionSummary; reveal: (id: string) => void }) {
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
    <div className="events">{session.events.map(event => <div className={'event ' + (event.message === session.error || event.type === 'warning' ? 'warning' : event.type.split('.')[0])} key={event.id}>
      <time>{stamp(event.timestamp, true)}</time><span className="bullet"/>
      <p>{event.message}{event.round && <References ids={event.round.addedIds} pick={reveal} selected=""/>}</p>
      {event.evidenceId && session.evidence.some(item => item.id === event.evidenceId) &&
        <button className="link" onClick={() => reveal(event.evidenceId!)}>
          证据 {seq(event.evidenceId)}<ArrowUpRight/></button>}
    </div>)}</div>
    <p className={'log-state ' + (session.state === 'failed' ? 'amber' : '')}>
      {running ? <LoaderCircle className="spin"/> : <Activity/>}{states[session.state]}
    </p>
    {session.error && !session.events.some(e => e.message === session.error) && <p className="warning">{session.error}</p>}
    {session.state === 'failed' && <div className="failure-help">
      <p>请复制蓝屏机器上 Windows 文件夹中的 MEMORY.DMP，或 Minidump 文件夹内对应时间的 .dmp，再试一次。</p>
      <button className="secondary" onClick={open} disabled={busy}><FolderOpen/>另选转储</button></div>}
    <div ref={atEnd}/>
  </article>
}

type Props = {
  session: SessionSummary; pane: Pane; change: (pane: Pane) => void
  report?: ReportV1; issue?: string; diagnose:()=>void; retry: () => void; open: () => void; busy: boolean
}

function Browser({ session, report, chosen, pick, back, needle }: {
  session: SessionSummary; report: ReportV1; chosen: string; pick: (id: string) => void; back: () => void; needle?: string
}) {
  const [query, setQuery] = useState('')
  const search = query.toLowerCase().trim()
  const items = !search ? session.evidence : session.evidence.filter(item =>
    [item.title, item.id, item.command, item.redactedContent, categories[item.category]]
      .some(value => value?.toLowerCase().includes(search)))
  const item = items.find(e => e.id === chosen) ?? items[0]
  const list = useRef<HTMLDivElement>(null)
  useEffect(() => {
    list.current?.querySelector('[aria-pressed=true]')?.scrollIntoView({ block: 'nearest' })
  }, [item?.id, query])
  return <div className="all-evidence">
    <section className="evidence-list full" aria-label="全部证据">
      <h2><BookOpenCheck/>调试证据<span className="count">{items.length}</span></h2>
      <label className="filter"><Search/><input type="search" placeholder="搜命令、模块或内容" maxLength={256} title="搜索脱敏证据 (Ctrl+F)" value={query}
        aria-label="搜索证据" onChange={e => setQuery(e.target.value)}/></label>
      <div className="evidence-rows scroll" ref={list}>
        {items.map(entry => <button key={entry.id} className={'evidence-row' + (entry === item ? ' selected' : '')}
          onClick={() => pick(entry.id)} aria-pressed={entry === item} data-evidence={entry.id}>
          <span className="num">{seq(entry.id)}</span>
          <span className="evidence-label">{entry.title}<small>{categories[entry.category]} · {stamp(entry.createdAt, true)}</small></span>
          <code>{entry.command}</code>
        </button>)}
      </div>
    </section>
    {item ? <Inspector key={item.id + ':' + query} needle={search || (item.id === chosen ? needle : undefined)} item={item} session={session} report={report} items={items} pick={pick}
      full expand={() => { pick(item.id); back() }}/> : <div className="no-results" role="status">
        <Search/><h3>没有匹配的证据</h3><p>搜索仅检查脱敏内容、命令和标题。</p>
        <button className="secondary" onClick={() => setQuery('')}><X/>清除筛选</button></div>}
  </div>
}

export function ReportView({ session, report, pane, change, issue, retry, open, busy, diagnose }: Props) {
  const { evidence } = session
  const [chosen, select] = useState('')
  const [needle, highlight] = useState<string>()
  const setChosen = (id: string, term?: string) => { select(id); highlight(term) }
  const reveal = (id: string, term?: string) => { setChosen(id, term); change('evidence') }
  useEffect(() => {
    if (!report) return
    function shortcut(event: KeyboardEvent) {
      if (!event.ctrlKey || event.key.toLowerCase() !== 'f' || document.querySelector('dialog[open]')) return
      event.preventDefault()
      change('evidence')
      requestAnimationFrame(() => {
        const field = document.querySelector<HTMLInputElement>('.evidence-list input[type=search]')
        field?.focus()
        field?.select()
      })
    }
    window.addEventListener('keydown', shortcut)
    return () => window.removeEventListener('keydown', shortcut)
  }, [report, change])
  if (!report && isActive(session.state)) return <section className="analyzing" role="status" aria-live="polite">
    <LoaderCircle className="spin"/><h2>正在分析蓝屏原因</h2>
    <p>{session.events.at(-1)?.message || '检查文件格式和系统架构'}</p>
    <span>自动匹配符号和模块。无需手动设置。</span>
  </section>
  if (!report || pane === 'activity') return <Log session={session} reveal={reveal} open={open} busy={busy}/>
  const current = evidence.find(item => item.id === chosen) ?? evidence.find(e=>e.category==='bugcheck') ?? evidence[0]
  if (pane === 'evidence') return <Browser needle={needle} session={session} report={report} chosen={current?.id ?? ''}
    pick={setChosen} back={() => change('overview')}/>
  const active = isActive(session.state)
  const last = session.events.at(-1)
  return <div className="overview-wrap">
    {(issue || active) && <div className={'run-banner' + (issue ? ' failed' : '')} role="status">
      {active ? <LoaderCircle className="spin"/> : <CircleAlert/>}
      <span>{issue || last?.message || states[session.state]}</span>
      <button className="link" onClick={() => change('activity')}>查看过程<ArrowRight/></button>
      {issue && session.events.some(e=>e.phase==='kimi' && e.message===issue) && <button className="secondary" disabled={busy} onClick={retry}>重新预览</button>}
    </div>}
    {report.brief ? <Overview key={report.source} report={report} selected="" pick={reveal} session={session} busy={busy} diagnose={diagnose}/> :
      <Report report={report} jump={reveal} selected={current?.id ?? ''} pick={reveal}/>}
  </div>
}
