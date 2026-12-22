import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ChevronDown, ChevronRight, CircleAlert, CircleCheck, CircleX, CloudUpload, Database, Download,
  FileBox, FlaskConical, FolderOpen, HardDrive, History, LoaderCircle, Menu, PanelLeftClose,
  Monitor, Search, Settings2, ShieldCheck, Check, Trash2, X, Workflow, PanelLeftOpen
} from 'lucide-react'
import type { AppSettings, ProviderPublicState, ReviewMode, SessionIndex, SessionSummary } from '../../shared/contracts'
import { EXAMPLE_ID } from '../../shared/constants'
import { Dialog, ExportDialog, SettingsDialog } from './Dialogs'
import { ReviewDialog } from './ReviewDialog'
import { Mark, Welcome } from './Welcome'
import { ReportView } from './ReportView'
import { api, describeError, isActive, lastReviewProblem, sizeOf, stamp, states, stopCode, type Pane } from './ui'

type Popup = 'settings' | 'export' | 'review' | 'delete'
type AsyncAction = () => Promise<void>
const tabs = { overview: '诊断概览', evidence: '调试证据', activity: '分析记录' } as const

export function App() {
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
    ? { ...session.report, ...session.localAssessment!, source: 'local' as const, apiUsage: undefined, review: undefined }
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
      const created = await api.startAnalysis(file)
      currentId.current = created.id
      setLocalView(false)
      setResume(undefined)
      setSession(created)
      setPane('overview')
      setFilter('')
      await Promise.all([load(created.id), list()])
    } catch (error) { reportError(error) }
    finally { setOpening(false) }
  }, [busy, popup, list, load, reportError])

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

  return <div className={'app-shell' + (compact ? ' compact' : '')} onDragOver={e => {
    e.preventDefault()
    if (!popup && !busy && e.dataTransfer.types.includes('Files')) setDrag(true)
  }} onDragLeave={e => { if (!e.relatedTarget) setDrag(false) }} onDrop={e => {
    e.preventDefault()
    setDrag(false)
    if (popup || busy) return
    const files = e.dataTransfer.files
    if (files.length !== 1 || !/\.dmp$/i.test(files[0]!.name)) {
      setNotice({ text: '每次请拖入一个 .dmp 文件', error: true })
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
        <button className={(session ? 'primary' : 'secondary') + ' open-dump'} disabled={busy} onClick={newDump} title="打开转储 (Ctrl+O)">
          <FolderOpen/><span>打开转储</span><kbd>Ctrl+O</kbd></button>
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
              <time>{stamp(item.updatedAt)}</time></span>
          </button>)}
          {!visible.length && <div className="empty-history">{filter ? '没有匹配的记录' :
            <><HardDrive/><span>暂无本地分析记录</span><small>打开转储后会保存在这里</small></>}</div>}
        </div>
      </nav>
      <div className="nav-bottom">
        <div><Database/>调试符号<span>{settings?.symbolServerEnabled ? '按需联网' : '本机缓存'}</span></div>
        <div><CloudUpload/>云端复核<span>{provider?.configured ? provider.name.split(' ')[0] + ' 已配置' : '未配置'}</span></div>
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
              {synthetic && <span className="tag">合成示例</span>}</div>
            <div className="file-meta">{session.dump.architecture} <i/>{session.dump.dumpClass}
              {!!session.dump.size && <> <i/>{sizeOf(session.dump.size)}</>}</div>
          </div></> : <><strong>分析工作台</strong><span className="slash">/</span><span className="dim">新建分析</span></>}
        </div>
        <div className="actions">
          {active && session?.id !== active.id && <button className="secondary" onClick={() => select(active.id)}>
            <LoaderCircle className="spin"/>正在分析</button>}
          {session && running && <button className="secondary" onClick={() => run(async () => {
            await api.cancelAnalysis(session.id)
            await refresh()
          })}><CircleX/>取消任务</button>}
          {session?.report && !running && <>
            {session.state === 'awaiting_cloud_consent' && <button className="link" onClick={() => run(async () => {
              await api.declineCloudAnalysis(session.id)
              await refresh()
            })} title="结束本次本地分析，之后仍可复核"><Check/>仅本地</button>}
            {session.report.source === 'local' && <button className="primary" disabled={busy} data-action="review"
              title="预览并选择本次复核可读的证据" onClick={browse}><Workflow/>{synthetic ? '演练 AI 复核' : 'AI 复核'}</button>}
            {hasCompare && session.report.review && <button className="secondary" disabled={busy} data-action="review"
              title="调整上次授权的证据，再次复核" onClick={browse}><Workflow/>重选证据</button>}
            <button className="secondary export-button" data-action="export" onClick={() => action('export')}>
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
              <button data-source="kimi" aria-pressed={!localView} onClick={() => { setLocalView(false); setPane('overview') }}>AI 复核</button>
            </div>}
            <span role="status" className={'session-state' + (session.state === 'failed' || issue ? ' warning' : '')}>
              {running ? <LoaderCircle className="spin"/> : issue ? <CircleAlert/> : session.report ? <CircleCheck/> : <CircleX/>}
              {issue && hasCompare && !localView ? '上次复核' : issue && !hasCompare ? '仅有本地结果'
                : hasCompare && localView && !running ? '本地报告' : states[session.state]}</span>
          </div>
        </nav>
        <main className="work-area">
          <ReportView key={session.id} session={session} report={report} pane={pane} change={setPane}
            issue={issue || undefined} retry={browse} open={newDump} busy={busy}/>
        </main>
      </> : <Welcome open={newDump} example={example} disabled={busy} online={!!settings?.symbolServerEnabled}/>}
      <footer className="statusbar">
        <span><Monitor/>Windows x64<span className="status-divider"/>DbgEng</span>
        <span><ShieldCheck/>{synthetic ? '示例数据 · 仅在本机展示' : session?.state === 'cloud_analyzing'
          ? '正在复核已确认的内容' : session?.state === 'completed_ai' ? localView ? '正在查看本地判断' : '已核对证据编号 · 结论仍需人工确认' : '转储文件保留在本机'}</span>
      </footer>
    </section>
    {drag && <div className="drop-overlay"><FileBox/>松开以打开单个 .dmp 文件</div>}
    {notice && <div className={'toast' + (notice.error ? ' error' : '')} role="status">{notice.text}
      <button className="icon" aria-label="关闭通知" onClick={() => setNotice(undefined)}><X/></button></div>}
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
