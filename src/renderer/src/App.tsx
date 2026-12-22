import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ChevronDown, ChevronRight, CircleAlert, CircleCheck, CircleX, CloudUpload, Database, Download,
  FileBox, FlaskConical, FolderOpen, HardDrive, History, LoaderCircle, Menu, PanelLeftClose,
  Monitor, Search, Settings2, ShieldCheck, Trash2, X, Workflow, PanelLeftOpen
} from 'lucide-react'
import type { AppSettings, ProviderPublicState, ReviewMode, SessionIndex, SessionSummary } from '../../shared/contracts'
import { EXAMPLE_ID } from '../../shared/constants'
import { Dialog, ExportDialog, SettingsDialog } from './Dialogs'
import { ReviewDialog } from './ReviewDialog'
import { Mark, Welcome } from './Welcome'
import { ReportView } from './ReportView'
import { api, describeError, isActive, lastReviewProblem, sizeOf, stamp, states, stopCode, type Pane } from './ui'

type Popup = 'settings' | 'export' | 'review' | 'delete' | 'joint' | 'saved-joint' | 'symbols'
type AsyncAction = () => Promise<void>
const tabs = { overview: '诊断概览', evidence: '调试证据', activity: '分析记录' } as const

export function App() {
  const [grant,setGrant] = useState<string>()
  const [sessions, setSessions] = useState<SessionIndex[]>([])
  const [session, setSession] = useState<SessionSummary | null>(null)
  const [providers, setProviders] = useState<ProviderPublicState[]>([])
  const [settings, setSettings] = useState<AppSettings>()
  const [pane, setPane] = useState<Pane>('overview')
  const [popup, setPopup] = useState<Popup>()
  const [filter, setFilter] = useState('')
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>()
  const [drag, setDrag] = useState(false)
  const [drawer, setDrawer] = useState(false)
  const [compact, setCompact] = useState(false)
  const [resume, setResume] = useState<{ ids: string[]; mode: ReviewMode }>()
  const [localView, setLocalView] = useState(false)
  const [opening, setOpening] = useState(false)
  const currentId = useRef('')
  const request = useRef(0)
  const indexRequest = useRef(0)
  const refreshTimer = useRef<number | undefined>(undefined)
  const active = sessions.find(item => isActive(item.state))
  const running = !!session && isActive(session.state)
  const busy = !!active || running || opening
  const synthetic = session?.id === EXAMPLE_ID
  const provider = providers.find(p => p.id === settings?.selectedProviderId)
  const hasCompare = !!session?.localAssessment && session.report?.source === 'kimi'
  const report = hasCompare && localView && session?.report
    ? { ...session.report, ...session.localAssessment!, source: 'local' as const, joint: undefined, apiUsage: undefined, review: undefined }
    : session?.report
  const issue = session && lastReviewProblem(session)
  const browse = () => { setResume(undefined); setDrawer(false); setPopup('review') }
  const search = filter.toLowerCase().trim()
  const visible = sessions.filter(item => [item.fileName, item.stopCode, states[item.state]]
    .some(field => field?.toLowerCase().includes(search)))
  const close = () => setPopup(undefined)
  const reportError = useCallback((error: unknown) => setNotice({ text: describeError(error), error: true }), [])
  function run(action: AsyncAction) { void action().catch(reportError) }

  const list = useCallback(async () => {
    const token = ++indexRequest.current
    const entries = await api.listSessions()
    if (token === indexRequest.current) setSessions(entries)
  }, [])

  const load = useCallback(async (id: string) => {
    const token = ++request.current
    const data = id === EXAMPLE_ID ? await api.getExample() : await api.getSession(id)
    if (token !== request.current || currentId.current !== id) return
    setSession(data)
    if (!data) currentId.current = ''
  }, [])

  function select(id: string) {
    setDrawer(false)
    setNotice(undefined)
    if (currentId.current === id && session?.id === id) return
    currentId.current = id
    setResume(undefined)
    setLocalView(false)
    setPane('overview')
    setSession(null)
    run(() => load(id))
  }
  function updateSettings(data: AppSettings, choices: ProviderPublicState[]) {
    const chosen = choices.find(p=>p.id===data.selectedProviderId)
    if (grant && (!chosen?.configured || provider?.id!==chosen.id || provider?.defaultModel!==chosen.defaultModel ||
      provider?.credentialSource!==chosen.credentialSource || provider?.maskedKey!==chosen.maskedKey)) {
      setGrant(undefined)
      setNotice({text:'模型或密钥已变更。分析新文件前请重新开启 AI。'})
      run(async () => { await api.authorizeJoint(null) })
    }
    setSettings(data)
    setProviders(choices)
  }
  useEffect(() => {
    let mounted = true
    void list().catch(reportError)
    void Promise.all([api.getSettings(), api.getProviders()]).then(([prefs, choices]) => {
      if (mounted) updateSettings(prefs, choices)
    }).catch(reportError)
    const off = api.onAnalysisEvent(event => {
      window.clearTimeout(refreshTimer.current)
      refreshTimer.current = window.setTimeout(() => {
        void list().catch(reportError)
        if (currentId.current === event.sessionId) void load(event.sessionId).catch(reportError)
        if (event.type === 'fatal') reportError(new Error(event.message))
      }, event.type === 'state.changed' ? 0 : 90)
    })
    return () => { mounted = false; off(); window.clearTimeout(refreshTimer.current) }
  }, [list, load, reportError])
  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(undefined), notice.error ? 7800 : 4200)
    return () => window.clearTimeout(timer)
  }, [notice])

  const open = useCallback(async (path?: string) => {
    if (busy || popup) return
    setOpening(true)
    setNotice(undefined)
    setDrawer(false)
    try {
      const file = path || await api.selectDump()
      if (!file) return
      const created = await api.startAnalysis(file,grant)
      currentId.current = created.id
      setLocalView(false)
      setResume(undefined)
      setSession(created)
      setPane('overview')
      setFilter('')
      await Promise.all([load(created.id), list()])
    } catch (error) { reportError(error) }
    finally { setOpening(false) }
  }, [busy, popup, list, load, reportError,grant])

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (popup) return
      if (event.ctrlKey && event.key.toLowerCase() === 'o') { event.preventDefault(); void open() }
      if (event.key === 'Escape') { setDrawer(false); setNotice(undefined) }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, popup])
  const example = () => select(EXAMPLE_ID)
  const newDump = () => void open()
  const refresh = async () => {
    close()
    await Promise.all([list(), currentId.current ? load(currentId.current) : Promise.resolve()])
  }
  async function remove() {
    if (!session || synthetic || running) return
    await api.deleteSession(session.id)
    close()
    request.current++
    currentId.current = ''
    setSession(null)
    setNotice({ text: '已删除这条历史记录，原始转储未改动。' })
    await list()
  }
  const exportFile = async (format: 'html' | 'json') => {
    close()
    if (session && await api.exportReport(session.id, format, report?.source)) setNotice({ text: '已导出脱敏报告' })
  }
  const action = (name: Popup) => { setResume(undefined); setDrawer(false); setPopup(name) }
  const home = () => {
    setNotice(undefined)
    currentId.current = ''
    request.current++
    setSession(null)
    setDrawer(false)
    setResume(undefined)
  }

  const chooseAI = () => {
    if (busy) return
    if (grant) {
      setGrant(undefined)
      run(async()=>{await api.authorizeJoint(null)})
    } else action('joint')
  }
  const confirmAI = () => {
    if (!provider || busy) return
    const selected = popup==='saved-joint' ? session?.id : undefined
    if (popup==='saved-joint' && !selected) return
    setOpening(true)
    run(async()=>{
      try {
        if (selected) {
          await api.diagnoseSaved(selected,provider.id)
          setLocalView(false)
          setPane('overview')
          await refresh()
        } else {
          setGrant(await api.authorizeJoint(provider.id))
          close()
          setNotice({text:'新打开的转储会自动用 AI 诊断，历史记录保持原样。'})
        }
      } catch (error) { close(); reportError(error) }
      finally { setOpening(false) }
    })
  }
  const chooseSymbols = () => {
    if (!settings || busy) return
    if (!settings.symbolServerEnabled) action('symbols')
    else run(async()=>{setSettings(await api.saveSettings({...settings,symbolServerEnabled:false}))})
  }
  return <div className={'app-shell' + (compact ? ' compact' : '')} onDragOver={e => {
    e.preventDefault()
    if (!popup && !busy && e.dataTransfer.types.includes('Files')) setDrag(true)
  }} onDragLeave={e => { if (!e.relatedTarget) setDrag(false) }} onDrop={e => {
    e.preventDefault()
    setDrag(false)
    if (popup || busy) return
    const files = e.dataTransfer.files
    if (files.length !== 1 || !/\.(dmp|html)$/i.test(files[0]!.name)) {
      setNotice({ text: '每次请拖入一个 .dmp 或本工具导出的 .html 文件', error: true })
      return
    }
    const path = api.getPathForFile(files[0]!)
    if (path) void open(path)
  }}>
    {drawer && <button className="backdrop" aria-label="收起侧边栏" onClick={() => setDrawer(false)}/>}
    <aside className={'sidebar' + (drawer ? ' expanded' : '')}>
      <header className="brand">
        <button title="回到首页" aria-label="回到首页" onClick={home}><Mark/>
          <span>Kernel Dump<small>AGENT <i>PRO</i></small></span></button>
        <button className="icon fold" title="收起侧边栏" aria-label="折叠导航" onClick={() => setCompact(true)}><PanelLeftClose/></button>
      </header>
      <div className="nav-top">
        <button className={(session ? 'primary' : 'secondary') + ' open-dump'} disabled={busy} onClick={newDump} title="打开转储或已导出报告 (Ctrl+O)">
          <FolderOpen/><span>{grant?'新建 AI 诊断':'打开转储'}</span><kbd>Ctrl+O</kbd></button>
        <button className={'demo-entry' + (synthetic ? ' active' : '')} onClick={example} data-action="example" title="查看合成示例">
          <FlaskConical/><span>合成示例</span><ChevronRight/></button>
      </div>
      <nav aria-label="历史记录" className="history">
        <header><History/>历史记录 <span>{sessions.length}</span></header>
        {(!!sessions.length || !!filter) && <label className="filter"><Search/><input type="search" aria-label="筛选历史记录"
          placeholder="文件名或停止码" value={filter} onChange={e => setFilter(e.target.value)}/></label>}
        <div className="history-rows scroll">
          {visible.map(item => <button title={item.fileName} key={item.id} onClick={() => select(item.id)}
            className={'history-item' + (session?.id === item.id ? ' active' : '')}>
            <b>{item.fileName}</b>
            <span>{isActive(item.state) && <LoaderCircle className="spin"/>}
              {item.stopCode && !isActive(item.state) ? stopCode(item.stopCode) : states[item.state]}
              {item.state==='completed_ai' ? <em className="history-ai">AI</em> : item.state==='completed_local' ? <em>本地</em> : null}
              <time>{stamp(item.updatedAt)}</time></span>
          </button>)}
          {!visible.length && <div className="empty-history">{filter ? '没有匹配的记录' :
            <><HardDrive/><span>暂无本地分析记录</span><small>打开转储后会保存在这里</small></>}</div>}
        </div>
      </nav>
      <div className="nav-bottom">
        <button className="mode-side" disabled={busy || !settings} onClick={chooseSymbols} aria-pressed={!!settings?.symbolServerEnabled}><Database/>自动配符号<span>{settings?.symbolServerEnabled ? '微软 + 本机' : '本机'}</span></button>
        <button className="mode-side" data-action="sidebar-joint" disabled={busy || !provider} onClick={chooseAI} aria-pressed={!!grant}>
          <CloudUpload/>新文件分析<span>{grant?'AI 联合诊断':'仅本机'}</span></button>
        <button className="settings-button" data-action="settings" disabled={!settings || !providers.length}
          onClick={() => action('settings')}><Settings2/>分析设置<ChevronRight/></button>
      </div>
    </aside>
    <section className="workspace">
      <header className="work-head">
        <button aria-label="展开侧边栏" className="icon menu" onClick={() => setDrawer(true)}><Menu/></button>
        <button aria-label="还原侧边栏" title="还原侧边栏" className="icon unfold" onClick={() => setCompact(false)}><PanelLeftOpen/></button>
        <div className="file-info">
          {session ? <><FileBox className="file-icon"/><div>
            <div className="file-name"><strong title={session.dump.fileName}>{session.dump.fileName}</strong>
              {(synthetic || session.report?.synthetic) && <span className="tag">合成示例</span>}</div>
            <div className="file-meta">{session.dump.architecture} <i/>{session.dump.dumpClass}
              {!!session.dump.size && <> <i/>{sizeOf(session.dump.size)}</>}</div>
          </div></> : <><strong>蓝屏诊断</strong><span className="slash">/</span><span className="dim">新建任务</span></>}
        </div>
        <div className="actions">
          {active && session?.id !== active.id && <button className="secondary" onClick={() => select(active.id)}>
            <LoaderCircle className="spin"/>正在分析</button>}
          {session && running && <button className="secondary" onClick={() => run(async () => {
            await api.cancelAnalysis(session.id)
            await refresh()
          })}><CircleX/>{session.report?.aiOutcome==='pending'?'停止并保留本地结果':'取消任务'}</button>}
          {session?.report && !running && <>
            {!session.report.fromHtml && <button className="secondary" disabled={busy} data-action="review"
              title="另行选择脱敏调试文本进行深入分析，发送前需要确认" onClick={browse}><Workflow/>
              {synthetic ? '离线演练' : session.report.review ? '重选证据' : '补充证据'}</button>}
            <button className="primary export-button" data-action="export" onClick={() => action('export')}>
              <Download/>导出报告<ChevronDown size={13}/></button>
          </>}
          {session && !synthetic && !running && <button className="icon delete" title="删除历史记录" aria-label="删除历史记录"
            onClick={() => action('delete')}><Trash2/></button>}
        </div>
      </header>
      {session ? <>
        <nav className="tabs" aria-label="报告视图">
          {(Object.keys(tabs) as Pane[]).map(id => <button key={id} type="button"
            aria-current={(session.report ? pane : 'activity') === id ? 'page' : undefined}
            disabled={!session.report && id !== 'activity'} data-tab={id} onClick={() => setPane(id)}>
            {tabs[id]}{id === 'evidence' && <span className="count">{session.evidence.length}</span>}
          </button>)}
          <div className="tab-end">
            {hasCompare && <div className="switcher" role="group" aria-label="报告来源">
              <button data-source="local" aria-pressed={localView} onClick={() => { setLocalView(true); setPane('overview') }}>本地判断</button>
              <button data-source="kimi" aria-pressed={!localView} onClick={() => { setLocalView(false); setPane('overview') }}>{session.report?.joint?'联合诊断':'补充意见'}</button>
            </div>}
            <span role="status" className={'session-state' + (session.state === 'failed' || issue ? ' warning' : '')}>
              {running ? <LoaderCircle className="spin"/> : issue ? <CircleAlert/> : session.report ? <CircleCheck/> : <CircleX/>}
              {issue && hasCompare && !localView ? '上次复核' : issue && !hasCompare ? '仅有本地结果'
                : hasCompare && localView && !running ? '本地报告' : session.report?.joint && !localView && !running ? 'AI 已参与' : states[session.state]}</span>
          </div>
        </nav>
        <main className="work-area">
          <ReportView key={session.id} session={session} report={report} pane={pane} change={setPane}
            issue={issue || undefined} retry={browse} open={newDump} busy={busy} diagnose={()=>action('saved-joint')}/>
        </main>
      </> : <Welcome open={newDump} example={example} disabled={busy} online={!!settings?.symbolServerEnabled} ai={!!grant} mode={chooseAI} symbols={chooseSymbols}/>}
      <footer className="statusbar">
        <span><Monitor/>Windows x64<span className="status-divider"/>DbgEng</span>
        <span><ShieldCheck/>{session?.report?.fromHtml?'仅重读报告，未发送给 AI':synthetic ? '示例数据 · 仅在本机展示' : session?.state === 'cloud_analyzing'
          ? '仅发送授权范围内的信息' : session?.state === 'completed_ai' ? localView ? '正在查看本地判断' : session.report?.joint ? 'AI 仅读取匿名诊断特征' : '已核对引用编号' : '转储文件保留在本机'}</span>
      </footer>
    </section>
    {drag && <div className="drop-overlay"><FileBox/>松开以打开转储或已导出的报告</div>}
    {notice && <div className={'toast' + (notice.error ? ' error' : '')} role="status">{notice.text}
      <button className="icon" aria-label="关闭通知" onClick={() => setNotice(undefined)}><X/></button></div>}
    {(popup === 'joint' || popup === 'saved-joint') && <Dialog close={close} busy={opening}
      title={popup==='saved-joint'?'用 AI 诊断这份记录':'为新文件开启 AI 联合诊断'}>
      <div className="modal-copy">
        <h3 className="scope"><ShieldCheck/>{provider?.name ?? 'Kimi'} · {popup==='saved-joint'?'仅当前这份记录':'当前窗口的新文件'}</h3>
        {popup==='saved-joint'
          ? <p>使用 <b>{session?.dump.fileName}</b> 已保存的证据，分析最可能的触发原因和验证办法。无需重新导入，不改变新文件的设置。</p>
          : <p>选择或拖入转储后自动使用 AI。此操作不重跑历史记录，HTML 始终离线。关闭窗口或切换服务后需重新授权。</p>}
        <p><b>会发给 Kimi</b>　公开停止码、异常类型、调用阶段、位置类别和证据匹配结果。按需补查，最多三轮，会使用模型额度。</p>
        <p><b>留在本机</b>　原始文件、驱动名、地址、偏移、路径、时间和调试原文。涉及公司数据时请确认允许发送上述特征。</p>
        {!provider?.configured && <p className="amber">当前没有可用密钥。配置 Kimi 后，再回来开启联合诊断。</p>}
      </div>
      <footer className="modal-actions"><button className="secondary" onClick={close}>仅在本机</button>
        {provider?.configured ? <button className="primary" data-action="enable-joint" disabled={opening} onClick={confirmAI}>
            {popup==='saved-joint'?'同意并诊断这份记录':'同意并开启'}</button> : <button className="primary" onClick={()=>action('settings')}>配置 Kimi</button>}
      </footer>
    </Dialog>}
    {popup === 'symbols' && settings && <Dialog close={close} title="自动补充 Windows 符号">
      <div className="modal-copy"><p>每次分析会先检查本机缓存。允许联网后，缺少 Windows 内核符号时，调试引擎会向微软请求匹配文件，并缓存到本机。</p>
        <p>请求可能包含模块或符号文件名、版本和构建标识，不会上传转储。此选择会保留，可随时关闭。</p></div>
      <footer className="modal-actions"><button className="secondary" onClick={close}>继续离线</button>
        <button className="primary" data-action="enable-symbols" onClick={()=>run(async()=>{
          setSettings(await api.saveSettings({...settings,symbolServerEnabled:true}));close()
        })}>允许从微软补充</button></footer>
    </Dialog>}
    {popup === 'settings' && settings && <SettingsDialog initial={settings} providers={providers} resume={!!resume}
      close={resume ? () => setPopup('review') : close} update={updateSettings} analyzing={busy}/>}
    {popup === 'review' && session && <ReviewDialog session={session} providers={providers} close={close} draft={resume}
      configure={draft => { setResume(draft); setPopup('settings') }}
      sent={() => { setLocalView(false); setPane('overview'); run(refresh) }}/>}
    {popup === 'export' && report && <ExportDialog close={close} report={report} onSave={format => run(() => exportFile(format))}/>}
    {popup === 'delete' && session && <Dialog close={close} title="删除历史记录">
      <div className="modal-copy"><p>删除 {session.dump.fileName} 的本地报告和调试证据？原始转储文件和已导出的副本都会保留。</p></div>
      <footer className="modal-actions"><button className="secondary" onClick={close}>取消</button>
        <button className="destructive" data-action="delete" onClick={() => { close(); run(remove) }}>删除记录</button></footer>
    </Dialog>}
  </div>
}
