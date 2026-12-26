import { Component, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { createRoot } from 'react-dom/client'
import {
  Activity,
  BookOpen,
  Check,
  CircleAlert,
  Command,
  FilePlus2,
  FileUp,
  History,
  House,
  LibraryBig,
  LoaderCircle,
  Minus,
  Moon,
  Orbit,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  ShieldCheck,
  Square,
  Sun,
  X
} from 'lucide-react'
import {
  askTargets,
  coverageNames,
  current,
  stopCode,
  type Scope,
  type AskScope,
  type Snapshot,
  type Sample
} from '../../shared/v2/case'
import type { CommandResult, Request } from '../../shared/v2/desktop'
import type { ModelSettings } from '../../shared/v2/model'
import {
  AppContext,
  Badge,
  SamplePicker,
  Brand,
  Button,
  DemoLabel,
  Dot,
  Hint,
  Refs,
  cn,
  destinations,
  pages,
  onlyPair,
  sampleName,
  useCase,
  useUI,
  type DialogSpec,
  type Page,
  type Tone,
  type UI
} from './common'
import { Home } from './Home'
import { Overview, Compare, Versions, Lab, firstPair } from './Overview'
import { Graph } from './Graph'
import { Symbols, Records, RawPanel } from './Evidence'
import { Chat, type Prompt } from './Chat'
import { Consent, Dialog } from './Dialogs'
import './styles/base.css'
import './styles/workspace.css'
import './styles/graph.css'
import './styles/panels.css'

function readOption(k: string) {
  try {
    return localStorage.getItem('v2-' + k)
  } catch {
    return null
  }
}
function remember(k: string, v: string) {
  try {
    localStorage.setItem('v2-' + k, v)
  } catch {
    /* 本机禁用持久化时保留窗口内设置 */
  }
}
function TopBar({ collapsed, collapse }: { collapsed: boolean; collapse: () => void }) {
  const { state, modal, theme, toggleTheme } = useUI()
  const { file, task } = state
  return (
    <header className="top-bar">
      <div className="window-brand">
        <Button
          kind="ghost"
          icon={collapsed ? PanelLeftOpen : PanelLeftClose}
          onClick={collapse}
          title="切换侧边栏 (Ctrl+B)"
          size="sm"
        />
        <Brand />
      </div>
      {file && (
        <div className="title-group">
          <span className="separator">/</span>
          <button className="case-name" disabled={!!task} title="重命名案件" onClick={() => modal('rename')}>
            <strong>{file.title}</strong>
            <Pencil size={12} />
          </button>
          {file.replay && <DemoLabel />}
          {file.lab && (
            <Hint tone="ok" icon={Activity}>
              合成实读
            </Hint>
          )}
        </div>
      )}
      <div className="grow" />
      <button className="command" title="查找操作与案件" onClick={() => modal('palette')}>
        <Search size={14} />
        查找操作<kbd>Ctrl K</kbd>
      </button>
      <Button
        icon={theme === 'dark' ? Sun : Moon}
        title={theme === 'dark' ? '切换至浅色' : '切换至深色'}
        kind="ghost"
        size="sm"
        onClick={toggleTheme}
      />
      <div className="system-buttons">
        <button title="最小化" onClick={() => window.kda.window('minimize')}>
          <Minus size={15} />
        </button>
        <button title="最大化或还原" onClick={() => window.kda.window('maximize')}>
          <Square size={12} />
        </button>
        <button title="关闭窗口" onClick={() => window.kda.window('close')}>
          <X size={16} />
        </button>
      </div>
    </header>
  )
}
function Sidebar() {
  const { state, send, page, go, modal, scope, settings } = useUI()
  const { file, task } = state
  const fresh = () => send({ op: 'pick', append: false })
  return (
    <nav className="sidebar" aria-label="工作区导航">
      <div className="nav-upper scroll">
        <button
          className="new-case"
          onClick={fresh}
          disabled={!!task || !state.engine}
          title="打开转储并新建案件 (Ctrl+O)"
        >
          <Plus size={17} />
          <span>新建调查</span>
          <kbd>Ctrl O</kbd>
        </button>
        <button
          className={cn('nav-item', !file && 'active')}
          title="开始页"
          onClick={() => send({ op: 'home' })}
          disabled={!!task}
        >
          <House />
          <span>开始页</span>
        </button>
        <button className="nav-item" onClick={() => modal('history')} title="历史案件" data-testid="history">
          <LibraryBig />
          <span>历史案件</span>
          <small>{state.history.length || ''}</small>
        </button>
        {file ? (
          <>
            <div className="nav-heading">本次调查</div>
            {pages.map((k, i) => {
              const { name, icon: Icon } = destinations[k]
              const count =
                k === 'records' ? file.evidence.length : k === 'versions' ? (current(file)?.version ?? 0) : null
              return (
                <button
                  className={cn('nav-item', page === k && 'active')}
                  aria-current={page === k ? 'page' : undefined}
                  data-testid={'nav-' + k}
                  title={name + ' (Ctrl+' + (i + 1) + ')'}
                  key={k}
                  onClick={() => go(k)}
                >
                  <Icon />
                  <span>{name}</span>
                  {!!count && (
                    <small>
                      {k === 'versions' ? 'v' : ''}
                      {count}
                    </small>
                  )}
                </button>
              )
            })}
            <div className="nav-heading">
              已导入 {file.samples.length} 份{' '}
              <small>
                {file.samples.filter((s) => s.status === 'opening').length
                  ? '已读 ' + file.samples.filter((s) => !!s.open).length
                  : '上限 3'}
              </small>
            </div>
            {file.samples.map((s) => (
              <button
                key={s.id}
                className={cn('sample-link', s.id === scope && 'picked')}
                title={sampleName(s) + ' · ' + collectionState(s)}
                aria-label={s.id + ' · ' + sampleName(s) + ' · ' + collectionState(s)}
                onClick={() => go('overview', s.id)}
              >
                <Badge id={s.id} />
                <span>
                  <strong>{sampleName(s)}</strong>
                  <small>
                    {s.open ? stopCode(s.open.value.code) : s.status === 'opening' ? '正在读取' : '未取得停止码'}
                    {s.symbolSnapshot
                      ? ' · 历史'
                      : s.status === 'partial'
                        ? ' · 部分可读'
                        : s.status === 'failed'
                          ? ' · 失败'
                          : ''}
                  </small>
                </span>
                <Dot
                  tone={
                    s.status === 'ready' && !s.symbolSnapshot ? 'ok' : s.status === 'failed' ? 'bad' : 'attention'
                  }
                />
              </button>
            ))}
            {file.samples.length < 3 && !file.replay && !file.lab && (
              <button
                className="nav-item append"
                title="追加样本"
                disabled={!!task}
                onClick={() => send({ op: 'pick', append: true })}
              >
                <FilePlus2 />
                <span>追加样本</span>
              </button>
            )}
          </>
        ) : (
          <>
            {!!state.history.length && <div className="nav-heading">最近打开</div>}
            {state.history.slice(0, 6).map((r) => (
              <button
                key={r.id}
                className="nav-item recent-item"
                title={r.title}
                disabled={!!task}
                onClick={() => send({ op: 'open', id: r.id })}
              >
                <History />
                <span>{r.title}</span>
              </button>
            ))}
          </>
        )}
      </div>
      <div className="nav-bottom">
        <button className="nav-item" title="快速指南" onClick={() => modal('guide')}>
          <BookOpen />
          <span>快速指南</span>
        </button>
        <button
          className="nav-item"
          data-testid="settings"
          title="设置 (Ctrl+,)"
          onClick={() => modal('settings')}
        >
          <Settings2 />
          <span>设置</span>
          {settings?.capabilities && <Dot tone="ok" />}
        </button>
      </div>
    </nav>
  )
}
function collectionState(s: Sample) {
  if (s.symbolSnapshot) return '仅历史证据，需重载符号'
  return {
    ready: '初查范围完整',
    opening: '正在读取',
    partial: '初查部分可读，详见调试记录',
    failed: '初查失败',
    cancelled: '初查中断'
  }[s.status]
}

function EvidenceStatus() {
  const { file, page, scope, sample, busy, send } = useCase()
  const old = file.samples.filter(
    (s) =>
      s.symbolSnapshot &&
      (page === 'symbols'
        ? sample.id === s.id
        : ['overview', 'graph', 'records'].includes(page)
          ? scope === 'all' || scope === s.id
          : true)
  )
  const pending =
    !busy && !file.lab && !file.replay && ['overview', 'compare'].includes(page)
      ? file.samples.filter(
          (s) =>
            (scope === 'all' || s.id === scope || page === 'compare') &&
            s.open &&
            ['ready', 'partial'].includes(s.status) &&
            !s.file.sha256
        )
      : []
  if (!old.length && !pending.length) return null
  return (
    <div className="evidence-status" role="status">
      {old.map((s) => (
        <div className="inline wrap" key={s.id} data-testid={'snapshot-' + s.id}>
          <Badge id={s.id} />
          <span title={s.symbolSnapshot?.reason}>符号授权已撤回 · 仅显示上次证据</span>
          <Refs ids={[s.symbolSnapshot?.ref]} />
          <Button size="xs" disabled={busy} icon={RefreshCw} onClick={() => send({ op: 'reload', sample: s.id })}>
            按当前目录重载
          </Button>
        </div>
      ))}
      {!!pending.length && (
        <div className="inline wrap">
          <CircleAlert size={14} />
          <span>指纹未核完 · {file.samples.length > 1 ? '暂不能确认文件重复' : '原件移动后将无法重新关联'}</span>
          {pending.map((s) => (
            <Button
              key={s.id}
              size="xs"
              data-testid={'fingerprint-' + s.id}
              title="从头读取原件，只补算 SHA-256，保留已有初查"
              onClick={() => send({ op: 'fingerprint', sample: s.id })}
            >
              补算 {s.id}
            </Button>
          ))}
        </div>
      )}
    </div>
  )
}

function Stage() {
  const { state, page, scope, modal, agentOpen, showAgent } = useUI()
  const View = {
    overview: Overview,
    compare: Compare,
    graph: Graph,
    symbols: Symbols,
    records: Records,
    versions: Versions,
    lab: Lab
  }[page]
  const file = state.file!
  return (
    <main className="stage" aria-label={destinations[page].name}>
      <header className="page-header">
        <h2>{destinations[page].name}</h2>
        {file.samples.length > 1 && ['overview', 'graph', 'symbols', 'records'].includes(page) ? (
          <SamplePicker allowAll={page !== 'symbols'} />
        ) : (
          current(file) && <Hint>v{current(file)!.version}</Hint>
        )}
        <div className="grow" />
        <Button
          icon={FileUp}
          kind="ghost"
          size="sm"
          title="预览摘要与离线报告"
          data-testid="report"
          disabled={!!state.task || !current(file)}
          onClick={() => modal('report')}
        >
          交接报告
        </Button>
        {!agentOpen && (
          <Button
            icon={Orbit}
            kind="soft"
            size="sm"
            data-testid="show-agent"
            title="调查助手 (Ctrl+J)"
            onClick={() => showAgent(true)}
          >
            调查助手
          </Button>
        )}
      </header>
      <EvidenceStatus />
      <View key={page + (['overview', 'symbols'].includes(page) ? scope : '')} />
    </main>
  )
}
function StatusBar() {
  const { state, send, modal, go } = useUI()
  const { engine, dia, task, temporary, file } = state
  const digest = task?.label === '核对文件指纹'
  const [time, tick] = useState(0)
  useEffect(() => {
    if (!task) return
    tick(0)
    const h = setInterval(() => tick(Math.max(0, Math.floor((Date.now() - Date.parse(task.at)) / 1000))), 1000)
    return () => clearInterval(h)
  }, [task?.at])
  return (
    <footer className="status-bar">
      <button title="查看调试组件与能力" onClick={() => modal('settings', 'runtime')}>
        <Dot tone={!engine ? 'bad' : state.engineIssue ? 'attention' : 'ok'} />
        {engine ? (state.engineIssue ? '基础调试 · 增强异常' : 'DbgEng · x64') : '引擎不可用'}
        {dia && <span>+ DIA</span>}
      </button>
      <span className="thin-line" />
      {task ? (
        <div className="inline progress-item" role="status">
          <LoaderCircle className="spin purple" size={13} />
          {task.target !== 'all' && askTargets(task.target).map((id) => <Badge key={id} id={id} />)}
          <strong>{task.label}</strong>
          {!!task.total && (
            <>
              <progress aria-label={task.label} max={task.total} value={task.done ?? 0} />
              <span className="mono">{Math.floor((100 * (task.done ?? 0)) / task.total)}%</span>
            </>
          )}
          {time > 0 && <span>{time}s</span>}
          <button
            onClick={() => send({ op: 'cancel' })}
            className="stop-task"
            title={digest ? '停止本轮文件核对并保留初查，稍后可补算指纹' : '停止当前任务'}
          >
            <Square size={10} />
            {digest ? '停止核对' : '停止'}
          </button>
        </div>
      ) : file ? (
        <button onClick={() => go('records', 'all')}>
          <Activity size={13} />
          {file.evidence.length} 条记录 · {file.samples.length} 份样本
        </button>
      ) : (
        <span>可离线调查</span>
      )}
      <div className="grow" />
      <button title="模型外发记录与授权" onClick={() => modal('settings', 'privacy')}>
        <ShieldCheck size={13} />
        {file?.grant ? '查看案件授权' : temporary ? '仅当前会话' : '本机保存'}
        {file?.sends.length ? ' · ' + file.sends.length + ' 条发送记录' : ''}
      </button>
      <span className="thin-line" />
      <button title="查找操作" onClick={() => modal('palette')}>
        <Command size={12} /> Ctrl K
      </button>
    </footer>
  )
}
function useWidth() {
  const [width, setWidth] = useState(window.innerWidth)
  useEffect(() => {
    const fn = () => setWidth(window.innerWidth)
    window.addEventListener('resize', fn)
    return () => window.removeEventListener('resize', fn)
  }, [])
  return width
}
function Feedback({ children }: { children: ReactNode }) {
  const [node, put] = useState<HTMLDialogElement>()
  useEffect(() => {
    const find = () => put(Array.from(document.querySelectorAll<HTMLDialogElement>('dialog[open]')).at(-1))
    const observer = new MutationObserver(find)
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['open']
    })
    find()
    return () => observer.disconnect()
  }, [])
  return node ? createPortal(children, node) : children
}
function Workbench() {
  const [state, update] = useState<Snapshot>()
  const [fault, fail] = useState('')
  const [page, setPage] = useState<Page>('overview')
  const [scope, select] = useState<Scope>('all')
  const [pairKey, setPair] = useState('')
  const [askOverride, askOnly] = useState<AskScope>()
  const [symbolTarget, pickSymbol] = useState<Scope>('A')
  const [popup, open] = useState<DialogSpec>()
  const [ids, raw] = useState<string>()
  const [theme, setTheme] = useState<'dark' | 'light'>(readOption('theme') === 'light' ? 'light' : 'dark')
  const [pinned, pin] = useState<boolean>()
  const [docked, dock] = useState<boolean>()
  const [prompt, setPrompt] = useState<Prompt>()
  const [settings, setSettings] = useState<ModelSettings>()
  const [drag, setDrag] = useState(false)
  const [size, resize] = useState(Number(readOption('dock')) || 0)
  const [message, setMessage] = useState<{ text: string; tone: Tone; ref?: string; caseId?: string }>()
  const [dropFiles, setDropFiles] = useState<File[]>()
  const width = useWidth()
  const file = state?.file
  const last = useRef<{ id?: string; count?: number }>({})
  const collapsed = pinned ?? (width < 1040 || (width < 1200 && !!file))
  const small = width < 1040
  const agentOpen = docked ?? (!small && page !== 'graph')
  const showAgent = (on: boolean) => dock(on)
  const close = () => {
    open(undefined)
    setDropFiles(undefined)
  }
  const modal: UI['modal'] = (name, value, target) => open({ name, value, target })
  const go: UI['go'] = (p, s, pair) => {
    if (pair) setPair(pair)
    if (s || pair || p === 'compare') askOnly(undefined)
    if (page !== p) {
      setPage(p)
      if (p === 'graph') dock(false)
      else if (page === 'graph' || small) dock(undefined)
    }
    if (s) select(s)
    else if (p === 'compare') select('all')
    else if (p === 'symbols' && scope === 'all') select('A')
    close()
  }
  const toast: UI['toast'] = (text, tone = 'ok') => setMessage({ text, tone })
  const toggleTheme = () => {
    const v = theme === 'dark' ? 'light' : 'dark'
    setTheme(v)
    remember('theme', v)
  }
  const refreshModel = async () => {
    try {
      setSettings(await window.kda.settings())
    } catch {
      setSettings(undefined)
      toast('模型设置无法读取，可继续本机调查', 'attention')
    }
  }
  async function dispatch(job: Promise<CommandResult>, op?: Request['op']): Promise<CommandResult> {
    try {
      const result = await job
      if (result.coverage) {
        const { coverage, ref, detail } = result
        const tone = coverage === 'complete' ? 'ok' : coverage === 'failed' ? 'bad' : 'attention'
        setMessage({
          text: [coverageNames[coverage], detail].filter(Boolean).join(' · '),
          tone,
          ref,
          caseId: file?.id
        })
      } else if (result.detail) toast(result.detail, result.ok ? 'ok' : 'bad')
      if (result.ok) {
        if (op && ['rename', 'open', 'demo', 'labSample', 'home', 'remove'].includes(op)) close()
      }
      return result
    } catch {
      const detail = '应用未能完成这项操作。请检查本机环境与记录。'
      toast(detail, 'bad')
      return { ok: false, detail }
    } finally {
      // 开始复测会清空旧能力。失败、取消或拒绝也应以网关实际状态为准。
      if (op === 'configure' || op === 'probe') await refreshModel()
    }
  }
  const send: UI['send'] = (r) => {
    if (r.op === 'dismiss' || r.op === 'pick') setMessage(undefined)
    return dispatch(window.kda.send(r), r.op)
  }
  useEffect(() => {
    let received = false
    const sync = (s: Snapshot) => {
      const id = s.file?.id,
        count = s.file?.samples.length ?? 0
      if (id !== last.current.id) {
        setPair('')
        askOnly(undefined)
        close()
        raw(undefined)
        setPrompt(undefined)
        setPage('overview')
        pickSymbol('A')
        dock(undefined)
        setMessage(undefined)
      }
      if (id !== last.current.id || count !== last.current.count) select(count === 1 ? 'A' : 'all')
      last.current = { id, count }
      update(s)
    }
    const remove = window.kda.subscribe((s) => {
      received = true
      sync(s)
    })
    window.kda
      .snapshot()
      .then((s) => {
        if (!received) sync(s)
      })
      .catch(() => fail('无法读取工作区。请检查应用目录与用户数据权限。'))
    void refreshModel()
    return remove
  }, [])
  useEffect(() => {
    document.documentElement.dataset.theme = theme
  }, [theme])
  useEffect(() => {
    if (!message) return
    const h = setTimeout(() => setMessage(undefined), message.tone === 'bad' ? 7500 : 3500)
    return () => clearTimeout(h)
  }, [message])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector('dialog[open]') || e.isComposing) return
      if (e.key === 'Escape' && small && agentOpen) {
        showAgent(false)
        return
      }
      if (!e.ctrlKey || e.altKey || e.shiftKey) return
      const k = e.key.toLowerCase()
      const keyPage = pages[Number(k) - 1]
      if (k === 'k') modal('palette')
      else if (k === ',') modal('settings')
      else if (k === 'b') pin(!collapsed)
      else if (k === 'o' && !state?.task) void send({ op: 'pick', append: false })
      else if (k === 'n' && !state?.task) void send({ op: 'home' })
      else if (k === 'j' && file) showAgent(!agentOpen)
      else if (keyPage && file) go(keyPage)
      else return
      e.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })
  if (!state)
    return (
      <div className="boot">
        <Brand />
        {fault ? (
          <>
            <p>{fault}</p>
            <Button onClick={() => location.reload()}>重试</Button>
          </>
        ) : (
          <LoaderCircle className="spin" />
        )}
      </div>
    )
  const target =
    file?.samples.find((s) => s.id === (page === 'symbols' && scope === 'all' ? symbolTarget : scope))?.id ??
    file?.samples[0]?.id ??
    'A'
  const pairs = file ? (current(file)?.pairs ?? []) : []
  const pair =
    page === 'compare' && file?.samples.length === 3
      ? onlyPair(pairs.find((p) => p.left + p.right === pairKey) ?? firstPair(pairs))
      : undefined
  const ui: UI = {
    state,
    pairKey,
    setPair: (k) => {
      setPair(k)
      askOnly(undefined)
    },
    askOnly,
    askScope: askOverride ?? pair ?? scope,
    scope,
    target,
    page,
    go,
    select: (s) => {
      askOnly(undefined)
      if (s !== 'all') pickSymbol(s)
      select(s)
    },
    send,
    agentOpen,
    showAgent,
    settings,
    refreshModel,
    modal,
    close,
    raw,
    toast,
    theme,
    toggleTheme,
    question: (goal, s, compose) => {
      if (!file || state.task) return
      if (s && !compose) askOnly(s)
      setPrompt({ goal, scope: s, compose })
      dock(true)
    }
  }
  const drop = (files: File[], append: boolean) => {
    close()
    setMessage(undefined)
    void dispatch(window.kda.drop(files, append), 'pick')
  }
  const dockWidth = Math.max(
    326,
    Math.min(size || Math.max(356, width * 0.28), 560, width - (collapsed ? 622 : 740))
  )
  const error = state.error
  const homeError = !file && state.importIssue && error
  const overlayError = homeError ? undefined : error
  return (
    <AppContext.Provider value={ui}>
      <div
        className={cn('shell', collapsed && 'collapsed', !file && 'start')}
        style={{ '--dock': dockWidth + 'px' } as CSSProperties}
        onDragOver={(e) => {
          e.preventDefault()
          if (!state.task && !document.querySelector('dialog[open]') && e.dataTransfer.types.includes('Files'))
            setDrag(true)
        }}
        onDragLeave={(e) => {
          if (!e.relatedTarget) setDrag(false)
        }}
        onDrop={(e) => {
          e.preventDefault()
          setDrag(false)
          if (document.querySelector('dialog[open]') || state.task) return
          const files = Array.from(e.dataTransfer.files)
          if (!files.length || files.length > 3) return toast('请选择一到三份 .dmp 文件', 'attention')
          if (file) {
            setDropFiles(files)
            modal('add')
          } else drop(files, false)
        }}
      >
        <TopBar collapsed={collapsed} collapse={() => pin(!collapsed)} />
        <div className="workspace">
          <Sidebar />
          {file?.samples.length ? (
            <>
              <Stage key={file.id} />
              {agentOpen && small && (
                <button aria-label="收起助手" className="dock-mask" onClick={() => showAgent(false)} />
              )}
              {agentOpen && !small && (
                <div
                  className="divider"
                  title="拖动调整调查助手宽度，双击复位"
                  onDoubleClick={() => {
                    resize(0)
                    remember('dock', '0')
                  }}
                  onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
                  onPointerMove={(e) => {
                    if (e.currentTarget.hasPointerCapture(e.pointerId))
                      resize(Math.max(326, Math.min(560, width - e.clientX)))
                  }}
                  onPointerUp={() => remember('dock', String(dockWidth))}
                />
              )}
              <Chat key={'chat' + file.id} prompt={prompt} consumed={() => setPrompt(undefined)} />
            </>
          ) : (
            <Home />
          )}
        </div>
        <StatusBar />
        {drag && (
          <div className="drop-mask">
            <div>
              <FileUp />
              <h2>松开以导入转储</h2>
              <p>{file ? '可以追加到当前案件或新建调查' : '所有原始文件都留在本机'}</p>
            </div>
          </div>
        )}
        {popup && <Dialog key={popup.name} spec={popup} files={dropFiles} onDrop={drop} />}
        {ids && file && <RawPanel ids={ids} onClose={() => raw(undefined)} />}
        {state.preview && <Consent key={state.preview.id} data={state.preview} />}
        {(error || message) && !(homeError && (!message || message.text === error)) && (
          <Feedback>
            <div role="status" className={'toast inline ' + (overlayError ? 'bad' : message?.tone)}>
              <button
                className="toast-dismiss"
                aria-label="关闭提示"
                onClick={() => {
                  if (overlayError) void send({ op: 'dismiss' })
                  setMessage(undefined)
                }}
              >
                {overlayError || message?.tone !== 'ok' ? <CircleAlert size={16} /> : <Check size={16} />}
                <span>{overlayError || message?.text}</span>
                <X size={14} />
              </button>
              {!error && message?.ref && file?.id === message.caseId && !ids && !popup && (
                <button
                  className="ref"
                  onClick={() => {
                    raw(message.ref)
                    setMessage(undefined)
                  }}
                >
                  {message.ref}
                </button>
              )}
            </div>
          </Feedback>
        )}
      </div>
    </AppContext.Provider>
  )
}
class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  override render() {
    return this.state.failed ? (
      <div className="boot">
        <Brand />
        <p>无法显示这份记录。重新打开工作区后可从历史案件继续。</p>
        <Button onClick={() => location.reload()}>重新打开</Button>
      </div>
    ) : (
      this.props.children
    )
  }
}
createRoot(document.getElementById('root')!).render(
  <Boundary>
    <Workbench />
  </Boundary>
)
