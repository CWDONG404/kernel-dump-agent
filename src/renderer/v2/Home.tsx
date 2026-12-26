import { useState } from 'react'
import {
  ArrowDownToLine,
  ArrowRight,
  ArrowUpRight,
  BookOpen,
  CircleAlert,
  ChevronDown,
  FileStack,
  Files,
  FolderOpen,
  History,
  Layers3,
  MonitorCog,
  ShieldCheck,
  Sparkles,
  Trash2
} from 'lucide-react'
import { handoffId, type IndexRow, type Replay } from '../../shared/v2/case'
import { labIds, labLabels, peerLab, type LabId } from '../../shared/v2/lab'
import { Button, cn, DemoLabel, Hint, Note, stamp, useUI } from './common'

// 切片示意只出现在导入页。单文件标记与分层视图共用相同的几何构造。
function MemorySlices() {
  return (
    <svg className="memory-slices" role="presentation" viewBox="0 0 352 214" fill="none">
      <defs>
        <pattern id="dots" width="12" height="12" patternUnits="userSpaceOnUse">
          <circle cx="1" cy="1" r=".82" fill="currentColor" opacity=".34" />
        </pattern>
      </defs>
      <rect x="22" y="4" width="323" height="208" fill="url(#dots)" />
      <g stroke="currentColor" opacity=".44" strokeDasharray="3 4">
        <path d="M48 64 238 169H321M36 141 238 28H304M37 111 145 171 298 89M113 59V139M245 45V124" />
      </g>
      {[2, 1, 0].map((layer) => (
        <g key={layer} transform={`translate(0 ${layer * 24})`}>
          <path
            d="M82 82 185 28Q189 26 194 28L279 72V80Q279 84 275 86L176 139Q171 142 165 140L85 97Q82 95 82 92Z"
            fill={layer ? 'var(--art-side)' : 'var(--accent-deep)'}
            stroke="currentColor"
            strokeWidth="1.2"
          />
          <path
            d="M85 79 185 25Q189 23 194 25L276 69Q282 73 275 77L176 130Q171 133 165 130L85 88Q78 83 85 79Z"
            fill={layer ? 'var(--art-base)' : 'var(--art-top)'}
            stroke={layer ? 'currentColor' : 'var(--bright)'}
            strokeWidth="1.35"
          />
          {layer > 0 && <path d="M103 87 184 43 254 79" stroke="currentColor" opacity=".5" />}
          <path d="M188 128 221 110 M228 106 237 101" stroke="currentColor" strokeWidth="2" />
        </g>
      ))}
      <g transform="matrix(.84 -.45 .84 .45 109 80)">
        <rect x="9" y="5" width="70" height="7" fill="#e3ddff" opacity=".55" rx="1.5" />
        <rect x="82" y="5" width="19" height="7" fill="#e3ddff" opacity=".32" rx="1.5" />
        <path
          d="M10 45H32L39 32 47 68 55 17 64 53 70 41 74 45H101"
          stroke="#faf9ff"
          strokeWidth="4.2"
          strokeLinejoin="round"
          strokeLinecap="round"
        />
        {Array.from({ length: 12 }, (_, i) => (
          <rect
            key={i}
            x={10 + i * 7.8}
            y="75"
            width="5.3"
            height="7"
            rx=".8"
            fill="#ece6ff"
            opacity={i % 4 === 3 ? 0.34 : 0.62}
          />
        ))}
      </g>
      <g fill="var(--art-base)" stroke="currentColor" strokeWidth="1.6">
        {[
          [48, 64],
          [36, 141],
          [304, 28],
          [321, 169]
        ].map(([x, y], i) => (
          <circle key={i} cx={x} cy={y} r="3.25" />
        ))}
      </g>
    </svg>
  )
}
export const branchNames: Record<Replay, string> = {
  counterexample: '寻找反例',
  similar: '共同依赖',
  partial: '关键缺页'
}
export function DemoLauncher({ compact = false }: { compact?: boolean }) {
  const { send, state } = useUI()
  const [branch, setBranch] = useState<Replay>('counterexample')
  const [scenario, setScenario] = useState<LabId>('access-v1')
  const peers = peerLab(scenario)
  const pageIO = scenario === 'page-io-v1'
  return (
    <div className="exercises">
      <section className={cn('demo-launch', compact && 'compact')}>
        <div className="demo-icon native-icon">
          <svg viewBox="0 0 72 66" fill="none" aria-hidden="true">
            {[5, 41].map((x) => (
              <g key={x} transform={`translate(${x} 12)`}>
                <path
                  d="M3 0H18L26 8V38Q26 42 22 42H4Q0 42 0 38V4Q0 0 3 0Z"
                  stroke="currentColor"
                  fill="var(--art-base)"
                  strokeWidth="1.35"
                />
                <path d="M18 0V8H26M6 13H16M6 19H12M6 31H19" stroke="currentColor" strokeWidth="1.5" />
              </g>
            ))}
            <path d="M3 37h64" stroke="var(--green)" strokeWidth="1.6" strokeDasharray="3 3" />
            <circle cx="18" cy="37" r="3" fill="var(--green)" />
            <circle cx="54" cy="37" r="3" fill="var(--amber)" />
          </svg>
        </div>
        <div className="grow">
          <div className="inline wrap">
            <h3>
              {pageIO
                ? '同一条指令，为什么调入失败？'
                : peers
                  ? '先查 A，下一份该查谁？'
                  : '同一处崩溃，访问了什么？'}
            </h3>
            <Hint tone="ok">合成实读</Hint>
          </div>
          <p>
            {!state.engine
              ? '需恢复本机调试引擎。'
              : state.temporary
                ? '需恢复安全存储，临时会话可使用下方回放。'
                : pageIO
                  ? '两份 0x7E 转储的访问目标也相同。用 DbgEng 复核下层状态。'
                  : peers
                    ? '本机生成三份 0x7E 转储。甲、乙、丙只改变 A 的访问目标。'
                    : '本机生成两份 0x7E 转储，用 DbgEng 核对访问目标。'}
          </p>
        </div>
        <div className="inline demo-controls">
          <div className="select-wrap">
            <select
              aria-label="合成实读场景"
              value={scenario}
              onChange={(e) => setScenario(e.target.value as LabId)}
            >
              {labIds.map((id) => (
                <option key={id} value={id}>
                  {labLabels[id]}
                </option>
              ))}
            </select>
            <ChevronDown size={14} />
          </div>
          <Button
            kind="soft"
            disabled={!!state.task || !state.engine || state.temporary}
            onClick={() => send({ op: 'labSample', scenario })}
            data-testid="start-lab"
          >
            开始实读 <ArrowRight size={15} />
          </Button>
        </div>
      </section>
      <section className={cn('demo-launch', compact && 'compact')}>
        <div className="demo-icon">
          <svg viewBox="0 0 72 66" fill="none" aria-hidden="true">
            <path
              d="M14 13C39 13 32 33 55 33M14 33H55M14 53C39 53 32 33 55 33"
              stroke="currentColor"
              strokeWidth="1.4"
            />
            {[13, 33, 53].map((y, i) => (
              <g key={y}>
                <rect x="3" y={y - 6} width={13} height={13} rx={3} fill="var(--art-base)" stroke="currentColor" />
                <circle cx={9.5} cy={y + 0.5} r={2} fill={['#af9fff', '#69d5bd', '#ffb45f'][i]} />
              </g>
            ))}
            <path d="M57 22L68 33 57 44 46 33Z" fill="var(--art-top)" stroke="currentColor" />
            <circle cx="57" cy="33" r="3" fill="var(--bright)" />
          </svg>
        </div>
        <div className="grow">
          <div className="inline">
            <h3>三台设备，一次故障？</h3>
            <DemoLabel />
          </div>
          <p>回放三份 0x9F 快照，追查电源请求的去向。</p>
        </div>
        <div className="inline demo-controls">
          <div className="select-wrap">
            <select aria-label="合成练习分支" value={branch} onChange={(e) => setBranch(e.target.value as Replay)}>
              {Object.entries(branchNames).map(([v, t]) => (
                <option key={v} value={v}>
                  {t}
                </option>
              ))}
            </select>
            <ChevronDown size={14} />
          </div>
          <Button
            kind="soft"
            disabled={!!state.task}
            onClick={() => send({ op: 'demo', branch })}
            data-testid="demo"
          >
            打开练习
            <ArrowRight size={15} />
          </Button>
        </div>
      </section>
    </div>
  )
}
export function CaseList({ rows, showId, evidence }: { rows: IndexRow[]; showId?: boolean; evidence?: string }) {
  const { state, send, modal, toast, raw } = useUI()
  const openRow = async (id: string) => {
    const result = await send({ op: 'open', id })
    if (!result.ok || !evidence) return
    try {
      const file = (await window.kda.snapshot()).file
      if (file && file.id === id && file.evidence.some((e) => e.id === evidence)) raw(evidence)
      else toast('该案中找不到 ' + evidence + '，请核实记录编号。', 'attention')
    } catch {
      toast('无法重新核对交接编号，请在调试记录中查询。', 'attention')
    }
  }
  return (
    <div className="case-list">
      {rows.map((row) => (
        <div key={row.id} className={cn('case-row', state.file?.id === row.id && 'active')}>
          <button className="case-link" disabled={!!state.task} onClick={() => openRow(row.id)}>
            <span className="case-link-icon">{row.count > 1 ? <Files size={19} /> : <FileStack size={19} />}</span>
            <span className="case-title">
              <strong>{row.title}</strong>
              <small>
                {showId && handoffId(row.id) && <span className="mono">{handoffId(row.id)} · </span>}
                {row.summary}
              </small>
            </span>
            {evidence ? (
              <Hint tone="purple">定位 {evidence}</Hint>
            ) : (
              <span className="case-code mono">{[...new Set(row.codes)].join(' / ')}</span>
            )}
            {row.replay ? (
              <DemoLabel />
            ) : row.lab ? (
              <Hint tone="ok">合成实读</Hint>
            ) : (
              <Hint>{row.count} 份转储</Hint>
            )}
            <time>{stamp(row.updated)}</time>
          </button>
          <Button
            icon={Trash2}
            kind="ghost"
            size="sm"
            title={'移除案件 ' + row.title}
            disabled={!!state.task}
            onClick={() => modal('delete', row.id)}
          />
        </div>
      ))}
    </div>
  )
}
export function Home() {
  const { state, send, modal } = useUI()
  const { history, task } = state
  const failure = state.importIssue ? state.error : undefined
  const recent = history.slice(0, 4)
  return (
    <main className="home scroll" data-testid="home">
      <div className="home-content">
        <div className="home-heading">
          <div>
            <span className="eyebrow">
              KERNEL DUMP AGENT <i>/</i> 02
            </span>
            <h1>开始调查</h1>
          </div>
          <Button icon={BookOpen} kind="ghost" onClick={() => modal('guide')}>
            快速指南 <ArrowUpRight size={14} />
          </Button>
        </div>
        <section className={cn('dropzone', !!failure && 'input-issue')} aria-label="转储导入区域">
          <MemorySlices />
          <div className="drop-inner">
            {failure ? (
              <div role="alert" className="drop-explain">
                <div className="inline">
                  <CircleAlert size={20} />
                  <h2>未导入这批文件</h2>
                </div>
                <p>{failure}</p>
                <small>请选择 1 – 3 份本机 Windows x64 内核转储（.dmp，文件头 PAGEDU64）。</small>
              </div>
            ) : (
              <>
                <div className="inline">
                  <ArrowDownToLine size={22} />
                  <h2>将转储文件拖到这里</h2>
                </div>
                <p>支持 1 – 3 份 Windows x64 内核转储，文件格式为 .dmp</p>
              </>
            )}
            <Button
              icon={FolderOpen}
              kind="solid"
              size="lg"
              data-testid="import"
              disabled={!state.engine}
              loading={!!task}
              onClick={() => send({ op: 'pick', append: false })}
            >
              {failure ? '重新选择' : '选择文件'} <kbd>Ctrl O</kbd>
            </Button>
            {failure && (
              <Button kind="ghost" onClick={() => send({ op: 'dismiss' })}>
                关闭提示
              </Button>
            )}
          </div>
        </section>
        <div className="privacy-line">
          <ShieldCheck size={15} />
          原始转储仅在本机读取，使用模型前需单独授权。
        </div>
        {(!state.engine || state.engineIssue) && (
          <Note tone={state.engine ? 'attention' : 'bad'}>
            {state.engine ? '增强组件异常，仅使用已核验的基础引擎。' : (state.engineIssue ?? '调试引擎不可用。')}{' '}
            <button className="link" onClick={() => modal('settings', 'runtime')}>
              查看调试环境
            </button>
          </Note>
        )}
        {state.temporary && <Note tone="attention">系统凭据保护不可用，本次案件仅在当前会话保留。</Note>}
        {state.locked > 0 && <Note tone="attention">{state.locked} 个历史案件无法解锁，已保留原始数据。</Note>}
        {recent.length > 0 && (
          <div className="home-section">
            <div className="block-title">
              <History size={17} />
              <h3>最近案件</h3>
              <div className="tail">
                <Button size="sm" kind="ghost" onClick={() => modal('history')}>
                  全部案件 <ArrowRight size={13} />
                </Button>
              </div>
            </div>
            <CaseList rows={recent} />
          </div>
        )}
        <div className="home-section">
          <div className="block-title">
            <Layers3 size={17} />
            <h3>体验联合调查</h3>
          </div>
          <DemoLauncher />
        </div>
        {!recent.length && (
          <div className="setup-row">
            <button onClick={() => modal('settings', 'runtime')}>
              <MonitorCog />
              <span>
                <strong>调试环境</strong>
                <small>
                  {state.engine
                    ? state.dia
                      ? 'DbgEng 与 DIA 已就绪'
                      : state.engineIssue
                        ? '仅基础引擎可用，查看修复步骤'
                        : '基础引擎已就绪，可选装 DIA'
                    : '调试引擎不可用'}
                </small>
              </span>
              <ArrowUpRight size={15} />
            </button>
            <button onClick={() => modal('settings', 'model')}>
              <Sparkles />
              <span>
                <strong>模型与访问</strong>
                <small>可选本机或云端模型，支持纯离线调查</small>
              </span>
              <ArrowUpRight size={15} />
            </button>
          </div>
        )}
      </div>
    </main>
  )
}
