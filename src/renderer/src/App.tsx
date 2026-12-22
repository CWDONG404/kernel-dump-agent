import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ArrowRight, ChevronDown, ChevronRight, CircleCheck, CircleX, CloudUpload, Database, Download,
  FileBox, FlaskConical, FolderOpen, HardDrive, History, Layers3, LoaderCircle, LockKeyhole, Menu,
  Monitor, Search, Settings2, ShieldCheck, Check, Trash2, X
} from 'lucide-react'
import type { AppSettings, ProviderPublicState, SessionIndex, SessionSummary } from '../../shared/contracts'
import { EXAMPLE_ID } from '../../shared/constants'
import { Dialog, ExportDialog, ReviewDialog, SettingsDialog } from './Dialogs'
import { ReportView } from './ReportView'
import { api, describeError, isActive, sizeOf, stamp, states, stopCode, type Pane } from './ui'

type Popup = 'settings' | 'export' | 'review' | 'delete'
type AsyncAction = () => Promise<void>
const tabs = { overview: '诊断概览', evidence: '调试证据', activity: '分析记录' } as const

function Mark() {
  return <svg className="mark" width="30" height="30" viewBox="0 0 32 32" fill="none" aria-hidden="true">
    <path d="m2 21 14 7 14-7v4l-14 7-14-7z" fill="#5673de"/>
    <path d="m2 13 14 7 14-7v5l-14 7-14-7z" fill="#7c9eff"/>
    <path d="m2 7.5 14-7 14 7-14 7z" fill="#aac5ff"/>
    <path d="m2 7.5 14 7 14-7V11l-14 7-14-7z" fill="#7393f4"/>
  </svg>
}

function Welcome({ open, example, disabled }: { open: () => void; example: () => void; disabled: boolean }) {
  return <main className="welcome">
    <div className="welcome-box">
      <div className="dropzone">
        <div className="drop-mark"><FileBox strokeWidth={1.35}/></div>
        <h1>打开内核转储</h1>
        <p>将 Windows x64 内核转储文件拖到窗口，或从本机选择。</p>
        <button className="primary" disabled={disabled} onClick={open}><FolderOpen/>选择 .dmp 文件</button>
        <small><LockKeyhole/>默认离线分析 · 无需 API Key</small>
      </div>
      <button className="sample-link" onClick={example} data-action="welcome-demo">
        <FlaskConical/><span><b>试读一份睡眠唤醒故障报告</b>
          <small>0x9F · 合成示例 · 不写入历史记录</small></span><ArrowRight/></button>
    </div>
  </main>
}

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
  const [opening, setOpening] = useState(false)
  const currentId = useRef('')
  const request = useRef(0)
  const indexRequest = useRef(0)
  const refreshTimer = useRef<number | undefined>(undefined)
  const active = sessions.find(item => isActive(item.state))
  const running = !!session && isActive(session.state)
  const busy = !!active || running || opening
  const synthetic = session?.id === EXAMPLE_ID
  const configured = providers.find(p => p.id === settings?.selectedProviderId)?.configured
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
    if (currentId.current === id && session?.id === id) return
    currentId.current = id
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
    setDrawer(false)
    try {
      const file = path || await api.selectDump()
      if (!file) return
      const created = await api.startAnalysis(file)
      currentId.current = created.id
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
    if (session && await api.exportReport(session.id, format)) setNotice({ text: '已导出脱敏报告' })
  }
  const action = (name: Popup) => { setDrawer(false); setPopup(name) }

  return <div className="app-shell" onDragOver={e => {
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
      <header className="brand"><Mark/><span>Kernel Dump Agent</span></header>
      <div className="nav-top">
        <button className="primary open-dump" disabled={busy} onClick={newDump} title="打开转储 (Ctrl+O)">
          <FolderOpen/><span>打开转储</span><kbd>Ctrl O</kbd></button>
        <button className={'demo-entry' + (synthetic ? ' active' : '')} onClick={example} data-action="example" title="查看合成示例">
          <FlaskConical/><span>合成示例</span><ChevronRight/></button>
      </div>
      <nav aria-label="历史记录" className="history">
        <header><History/>历史记录 <span>{sessions.length}</span></header>
        <label className="filter"><Search/><input type="search" aria-label="筛选历史记录"
          placeholder="文件名或停止码" value={filter} onChange={e => setFilter(e.target.value)}/></label>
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
        <div><CloudUpload/>云端复核<span>{configured ? '已配置' : '未配置'}</span></div>
        <button className="settings-button" data-action="settings" disabled={!settings || !providers.length}
          onClick={() => action('settings')}><Settings2/>分析设置<ChevronRight/></button>
      </div>
    </aside>
    <section className="workspace">
      <header className="work-head">
        <button aria-label="展开侧边栏" className="icon menu" onClick={() => setDrawer(true)}><Menu/></button>
        <div className="file-info">
          {session ? <><FileBox className="file-icon"/><div>
            <div className="file-name"><strong title={session.dump.fileName}>{session.dump.fileName}</strong>
              {synthetic && <span className="tag">合成示例</span>}</div>
            <div className="file-meta">{session.dump.architecture} <i/>{session.dump.dumpClass}
              {!!session.dump.size && <> <i/>{sizeOf(session.dump.size)}</>}</div>
          </div></> : <><Layers3 className="file-icon"/><strong>分析工作台</strong></>}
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
            })}><Check/>保留本地</button>}
            {session.report.source === 'local' && <button className="secondary" disabled={busy} data-action="review"
              onClick={() => action('review')}><CloudUpload/>复核预览</button>}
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
          <span className={'session-state' + (session.state === 'failed' ? ' warning' : '')}>
            {running ? <LoaderCircle className="spin"/> : session.report ? <CircleCheck/> : <CircleX/>}
            {states[session.state]}</span>
        </nav>
        <main className="work-area">
          <ReportView key={session.id} session={session} pane={pane} change={setPane}/>
        </main>
      </> : <Welcome open={newDump} example={example} disabled={busy}/>}
      <footer className="statusbar">
        <span><Monitor/>Windows x64<span className="status-divider"/>DbgEng</span>
        <span><ShieldCheck/>{synthetic ? '示例数据 · 仅在本机展示' : session?.state === 'cloud_analyzing'
          ? '正在复核已确认的内容' : session?.state === 'completed_ai' ? '已检查引用编号' : '转储文件保留在本机'}</span>
      </footer>
    </section>
    {drag && <div className="drop-overlay"><FileBox/>松开以打开单个 .dmp 文件</div>}
    {notice && <div className={'toast' + (notice.error ? ' error' : '')} role="status">{notice.text}
      <button className="icon" aria-label="关闭通知" onClick={() => setNotice(undefined)}><X/></button></div>}
    {popup === 'settings' && settings && <SettingsDialog initial={settings} providers={providers} close={close}
      update={updateSettings} analyzing={busy}/>}
    {popup === 'review' && session && <ReviewDialog session={session} providers={providers} close={close}
      sent={() => run(refresh)}/>}
    {popup === 'export' && <ExportDialog close={close} synthetic={synthetic} onSave={format => run(() => exportFile(format))}/>}
    {popup === 'delete' && session && <Dialog close={close} title="删除历史记录">
      <div className="modal-copy"><p>删除 {session.dump.fileName} 的本地报告和调试证据？原始转储文件和已导出的副本都会保留。</p></div>
      <footer className="modal-actions"><button className="secondary" onClick={close}>取消</button>
        <button className="destructive" data-action="delete" onClick={() => { close(); run(remove) }}>删除记录</button></footer>
    </Dialog>}
  </div>
}
