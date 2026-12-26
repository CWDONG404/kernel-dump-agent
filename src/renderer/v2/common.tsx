import { createContext, useContext, useEffect, useRef, type ButtonHTMLAttributes, type ReactNode } from 'react'
import {
  Activity,
  Boxes,
  CircleAlert,
  FileSearch,
  GitCompareArrows,
  History,
  Layers3,
  LoaderCircle,
  MessageSquarePlus,
  Network,
  ShieldCheck,
  SquareTerminal,
  X,
  type LucideIcon
} from 'lucide-react'
import {
  coverageNames,
  current,
  pairNames,
  pairScopes,
  type Pair,
  type AskScope,
  stopCode,
  strengthNames,
  symbolNames,
  type Evidence,
  type PairKind,
  type Sample,
  type Scope,
  type Snapshot,
  type Strength,
  type Target
} from '../../shared/v2/case'
import type { NativeSymbolState } from '../../shared/v2/native'
import type { ModelSettings } from '../../shared/v2/model'
import type { CommandResult, Request } from '../../shared/v2/desktop'

export const destinations = {
  overview: { name: '调查概览', icon: Layers3 },
  compare: { name: '样本对比', icon: GitCompareArrows },
  graph: { name: '证据图谱', icon: Network },
  symbols: { name: '符号中心', icon: Boxes },
  records: { name: '调试记录', icon: SquareTerminal },
  lab: { name: '补证与复测', icon: MessageSquarePlus },
  versions: { name: '判断历史', icon: History }
} satisfies Record<string, { name: string; icon: LucideIcon }>
export type Page = keyof typeof destinations
export const pages = Object.keys(destinations) as Page[]
export function onlyPair(pair: Pick<Pair, 'left' | 'right'> | undefined): AskScope | undefined {
  return pair && pairScopes.find((id) => id === pair.left + pair.right)
}
export type DialogName =
  | 'revision'
  | 'history'
  | 'rename'
  | 'settings'
  | 'report'
  | 'palette'
  | 'manual'
  | 'trial'
  | 'tool'
  | 'guide'
  | 'delete'
  | 'module'
  | 'add'
export type DialogSpec = { name: DialogName; value?: string; target?: Target }
export type Tone = 'ok' | 'info' | 'attention' | 'bad' | 'neutral' | 'purple'
export interface UI {
  state: Snapshot
  page: Page
  pairKey: string
  setPair: (key: string) => void
  askScope: AskScope
  askOnly: (scope: AskScope) => void
  go: (page: Page, scope?: Scope, pair?: string) => void
  scope: Scope
  target: Target
  select: (scope: Scope) => void
  modal: (name: DialogName, value?: string, target?: Target) => void
  close: () => void
  raw: (ref: string) => void
  send: (r: Request) => Promise<CommandResult>
  toast: (value: string, level?: Tone) => void
  question: (goal: string, scope?: AskScope, compose?: boolean) => void
  showAgent: (on: boolean) => void
  agentOpen: boolean
  settings?: ModelSettings
  refreshModel: () => Promise<void>
  theme: 'dark' | 'light'
  toggleTheme: () => void
}
export const AppContext = createContext<UI | null>(null)
export const useUI = () => useContext(AppContext)!
export function useCase() {
  const ui = useUI()
  const file = ui.state.file!
  const sample = file.samples.find((s) => s.id === ui.target) ?? file.samples[0]!
  return { ...ui, file, sample, judgment: current(file), busy: !!ui.state.task }
}
export const cn = (...names: (false | undefined | null | string)[]) => names.filter(Boolean).join(' ')
export const day = (value: string) =>
  new Date(value).toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' })
export const hour = (value: string, seconds = false) =>
  new Date(value).toLocaleTimeString('zh-CN', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: seconds ? '2-digit' : undefined
  })
export const stamp = (value: string) => day(value) + ' ' + hour(value)
export const when = (ms: number) => (ms < 1000 ? Math.round(ms) + ' ms' : (ms / 1000).toFixed(1) + ' s')
export const sampleName = (s: Sample) => (s.file.path ? s.file.name : '合成样本 ' + s.id)
export const sampleType = (s: Sample) => {
  const text = s.open?.value.dumpClass ?? ''
  if (/small|mini|triage/i.test(text)) return '小型'
  if (/active/i.test(text)) return '活动'
  if (/full|complete/i.test(text)) return '完整'
  if (/kernel/i.test(text)) return '内核'
  return text || '待识别'
}
export function Brand({ icon = false }: { icon?: boolean }) {
  return (
    <span className="brand">
      <svg viewBox="0 0 36 30" fill="none" aria-hidden="true">
        <path d="M7 2h7L7 23H0z" fill="#aba1ff" />
        <path d="M17 7h7l-7 21h-7z" fill="currentColor" />
        <path d="M29 2h7l-7 21h-7z" fill="#8875f9" />
      </svg>
      {!icon && (
        <>
          Kernel Dump Agent<span className="brand-version">V2</span>
        </>
      )}
    </span>
  )
}
type BtnProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  icon?: LucideIcon
  kind?: 'solid' | 'soft' | 'danger' | 'ghost' | 'border'
  size?: 'xs' | 'sm' | 'md' | 'lg'
  loading?: boolean
}
export function Button({
  icon: Icon,
  kind = 'border',
  size = 'md',
  loading,
  className,
  children,
  ...p
}: BtnProps) {
  return (
    <button
      type="button"
      {...p}
      disabled={p.disabled || loading}
      className={cn('button', kind, size, !children && 'icon-only', className)}
      aria-label={p['aria-label'] ?? (!children ? p.title : undefined)}
    >
      {loading ? (
        <LoaderCircle size={16} className="spin" />
      ) : Icon ? (
        <Icon size={size === 'xs' ? 13 : size === 'lg' ? 18 : 16} />
      ) : null}
      {children}
    </button>
  )
}
export function Hint({
  children,
  tone = 'neutral',
  title,
  icon: Icon
}: {
  children: ReactNode
  tone?: Tone
  title?: string
  icon?: LucideIcon
}) {
  return (
    <span className={'hint ' + tone} title={title}>
      {Icon && <Icon size={13} />}
      {children}
    </span>
  )
}
export function Dot({ tone = 'neutral' }: { tone?: Tone }) {
  return <i className={'dot ' + tone} />
}
export function Badge({ id }: { id: Scope }) {
  return <span className={'target-badge target-' + id}>{id === 'all' ? '全' : id}</span>
}
export const pairTones: Record<PairKind, Tone> = {
  duplicate: 'info',
  separate: 'bad',
  similar: 'purple',
  joint: 'ok',
  unknown: 'attention'
}
export function PairBadge({ kind }: { kind: PairKind }) {
  return <Hint tone={pairTones[kind]}>{pairNames[kind]}</Hint>
}
export function StrengthBadge({ value }: { value: Strength }) {
  return (
    <Hint
      tone={value === 'conflict' ? 'bad' : value === 'direct' ? 'ok' : value === 'linked' ? 'purple' : 'attention'}
    >
      {strengthNames[value]}
    </Hint>
  )
}
export function SymbolBadge({ value }: { value: NativeSymbolState }) {
  return (
    <Hint
      tone={
        value === 'matched'
          ? 'ok'
          : value === 'error' || value === 'mismatch'
            ? 'bad'
            : value === 'unverified' || value === 'not_found' || value === 'no_identity'
              ? 'attention'
              : value === 'exports'
                ? 'info'
                : 'neutral'
      }
    >
      {symbolNames[value]}
    </Hint>
  )
}
export function Coverage({ entry }: { entry: Evidence }) {
  return (
    <Hint
      title={entry.coverage === 'absent' ? '已保存本次查询记录，当前转储没有提供可用数据。' : entry.detail}
      tone={entry.coverage === 'complete' ? 'ok' : entry.coverage === 'failed' ? 'bad' : 'attention'}
    >
      {coverageNames[entry.coverage]}
    </Hint>
  )
}
export function Refs({ ids, limit = 4 }: { ids: (string | undefined)[]; limit?: number }) {
  const { raw, state } = useUI()
  const refs = [...new Set(ids.filter((id): id is string => !!id))]
  if (!refs.length) return null
  return (
    <span className="refs">
      {refs.slice(0, limit).map((id) => {
        const e = state.file?.evidence.find((e) => e.id === id)
        return (
          <button
            key={id}
            className="ref"
            title={e ? e.target + ' · ' + e.title + ' · ' + e.detail : '查看本案证据'}
            onClick={(ev) => {
              ev.stopPropagation()
              raw(id)
            }}
          >
            {id}
          </button>
        )
      })}
      {refs.length > limit && (
        <button
          className="ref"
          title="展开关联记录"
          onClick={(ev) => {
            ev.stopPropagation()
            raw(refs.join(','))
          }}
        >
          +{refs.length - limit}
        </button>
      )}
    </span>
  )
}
export function Empty({
  icon: Icon = FileSearch,
  title,
  detail,
  action
}: {
  icon?: LucideIcon
  title: string
  detail: string
  action?: ReactNode
}) {
  return (
    <div className="empty">
      <div>
        <Icon size={26} strokeWidth={1.6} />
      </div>
      <h3>{title}</h3>
      <p>{detail}</p>
      {action}
    </div>
  )
}
export function Block({
  title,
  icon: Icon,
  tail,
  children,
  className
}: {
  title: string
  icon?: LucideIcon
  tail?: ReactNode
  children: ReactNode
  className?: string
}) {
  return (
    <section className={cn('block', className)}>
      <div className="block-title">
        {Icon && <Icon size={17} />}
        <h3>{title}</h3>
        {tail && <div className="tail">{tail}</div>}
      </div>
      {children}
    </section>
  )
}
export function SamplePicker({ allowAll = true }: { allowAll?: boolean }) {
  const { file, scope, select, sample } = useCase()
  return (
    <div className="segmented sample-picker" aria-label="目标范围">
      {allowAll && file.samples.length > 1 && (
        <button
          data-testid="select-all"
          className={scope === 'all' ? 'selected' : ''}
          onClick={() => select('all')}
        >
          全案
        </button>
      )}
      {file.samples.map((s) => (
        <button
          key={s.id}
          data-testid={'select-' + s.id}
          className={(allowAll && file.samples.length > 1 ? scope : sample.id) === s.id ? 'selected' : ''}
          title={s.file.name}
          onClick={() => select(s.id)}
        >
          <span className={'letter target-' + s.id}>{s.id}</span>
          <span className="pick-code">{s.open ? stopCode(s.open.value.code) : '···'}</span>
        </button>
      ))}
    </div>
  )
}
export function Note({
  tone = 'info',
  icon: Icon,
  children
}: {
  tone?: Tone
  icon?: LucideIcon
  children: ReactNode
}) {
  const Glyph = Icon ?? (tone === 'ok' ? ShieldCheck : CircleAlert)
  return (
    <div className={'note ' + tone}>
      <Glyph size={16} />
      <div>{children}</div>
    </div>
  )
}
export function Field({ label, desc, children }: { label: string; desc?: ReactNode; children: ReactNode }) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
      {desc && <small>{desc}</small>}
    </label>
  )
}
export function Switch({
  checked,
  disabled,
  onChange,
  label,
  detail
}: {
  checked: boolean
  disabled?: boolean
  onChange: (n: boolean) => void
  label: string
  detail?: ReactNode
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      className="toggle"
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <span>
        <strong>{label}</strong>
        {detail && <small>{detail}</small>}
      </span>
      <i aria-hidden="true" />
    </button>
  )
}
export function Surface({
  title,
  sub,
  icon: Icon,
  children,
  foot,
  onClose,
  size = 'normal',
  drawer = false
}: {
  title: string
  sub?: ReactNode
  icon?: LucideIcon
  children: ReactNode
  foot?: ReactNode
  onClose: () => void
  size?: 'small' | 'normal' | 'wide' | 'large'
  drawer?: boolean
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const el = dialog.current!
    el.showModal()
    el.querySelector<HTMLElement>('[data-autofocus]')?.focus({ preventScroll: true })
    return () => {
      el.close()
    }
  }, [])
  return (
    <dialog
      ref={dialog}
      aria-label={title}
      className={cn('surface', size, drawer && 'drawer')}
      onCancel={(e) => {
        e.preventDefault()
        onClose()
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          const r = e.currentTarget.getBoundingClientRect()
          if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) onClose()
        }
      }}
    >
      <header>
        {Icon && (
          <span className="dialog-icon">
            <Icon size={20} />
          </span>
        )}
        <div>
          <h2>{title}</h2>
          {sub && <span className="dialog-sub">{sub}</span>}
        </div>
        <Button icon={X} kind="ghost" title="关闭" onClick={onClose} />
      </header>
      <div className="surface-body">{children}</div>
      {foot && <footer>{foot}</footer>}
    </dialog>
  )
}

export const DemoLabel = () => (
  <Hint tone="purple" icon={Activity}>
    合成回放
  </Hint>
)
