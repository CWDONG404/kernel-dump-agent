import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent } from 'react'
import {
  ArrowLeftRight,
  ArrowRight,
  Binary,
  Box,
  Bug,
  CircleHelp,
  Columns3,
  Cpu,
  FileText,
  Focus,
  HardDrive,
  Layers,
  Link2,
  Maximize,
  MemoryStick,
  Minus,
  MousePointer2,
  Network,
  Plus,
  RotateCcw,
  Route,
  Search,
  Split,
  Workflow,
  X,
  Zap,
  type LucideIcon
} from 'lucide-react'
import { buildGraph, type GraphNode, type NodeKind, type GraphLevel } from '../../shared/v2/graph'
import { Button, cn, Empty, Hint, Refs, useCase, type Tone } from './common'

const types: Record<NodeKind, [string, LucideIcon, string]> = {
  bugcheck: ['停止码', Bug, 'coral'],
  exception: ['异常现场', Zap, 'amber'],
  thread: ['线程', Workflow, 'blue'],
  frame: ['栈帧', Layers, 'blue'],
  module: ['模块', Box, 'violet'],
  device: ['设备', HardDrive, 'teal'],
  irp: ['电源请求', Route, 'blue'],
  symbol: ['符号', Binary, 'teal'],
  evidence: ['证据', FileText, 'slate'],
  hypothesis: ['假说', CircleHelp, 'violet'],
  queue: ['交接', Split, 'teal'],
  process: ['进程', Cpu, 'blue'],
  comparison: ['对照', ArrowLeftRight, 'violet'],
  memory: ['内存', MemoryStick, 'teal']
}
const levels: Record<GraphLevel, [string, Tone]> = {
  fact: ['可核事实', 'ok'],
  link: ['关联线索', 'purple'],
  conflict: ['冲突', 'bad'],
  hypothesis: ['待验证', 'info'],
  missing: ['证据缺口', 'attention']
}
const W = 188,
  H = 78,
  GAP = 72,
  STEP = 166
type Position = { x: number; y: number }
const pos = (node: GraphNode) => node as GraphNode & Position
function layout(nodes: GraphNode[]) {
  const cols = [...new Set(nodes.map((n) => n.column))].sort()
  const counts = cols.map((c) => nodes.filter((n) => n.column === c).length)
  const tallest = Math.max(1, ...counts)
  const placed = cols.flatMap((c, i) => {
    const items = nodes.filter((n) => n.column === c)
    const offset = ((tallest - items.length) * STEP) / 2
    return items.map((n, j) => ({ ...n, x: 50 + i * (W + GAP), y: 66 + offset + j * STEP }))
  })
  return {
    placed,
    map: new Map(placed.map((n) => [n.id, n])),
    height: 132 + (tallest - 1) * STEP + H,
    width: 100 + cols.length * (W + GAP) - GAP
  }
}
function rounded(vertices: number[][], radius = 11) {
  const points = vertices.map((v) => ({ x: v[0]!, y: v[1]! }))
  let d = 'M' + points[0]!.x + ',' + points[0]!.y
  function toward(v: Position, t: Position) {
    const dx = t.x - v.x,
      dy = t.y - v.y
    const f = Math.min(0.5, radius / Math.max(0.01, Math.hypot(dx, dy)))
    return v.x + f * dx + ',' + (v.y + f * dy)
  }
  for (let i = 1; i < points.length - 1; i++) {
    const p = points[i]!
    d += ' L' + toward(p, points[i - 1]!) + ' Q' + p.x + ',' + p.y + ' ' + toward(p, points[i + 1]!)
  }
  const end = points.at(-1)!
  return d + ' L' + end.x + ',' + end.y
}
function route(a: GraphNode & Position, b: GraphNode & Position, index: number) {
  const forward = b.x > a.x
  const x = a.x + (forward || a.x === b.x ? W : 0),
    y = a.y + H / 2
  const tx = b.x + (forward ? 0 : W),
    ty = b.y + H / 2
  if (a.x === b.x) return `M ${x} ${y} C ${x + 48} ${y} ${tx + 48} ${ty} ${tx} ${ty}`
  if (Math.abs(a.x - b.x) <= W + GAP) return `M ${x} ${y} C ${(tx + x) / 2} ${y} ${(tx + x) / 2} ${ty} ${tx} ${ty}`
  const direction = forward ? 1 : -1
  const lane = Math.floor(index % 4)
  const my =
    ty === y
      ? y + (a.kind === 'queue' ? 1 : -1) * (H / 2 + 24 + lane * 4)
      : y + Math.sign(ty - y) * (H / 2 + 17 + lane * 5)
  return rounded([
    [x, y],
    [x + direction * (20 + lane * 6), y],
    [x + direction * (20 + lane * 6), my],
    [tx - direction * (18 + lane * 7), my],
    [tx - direction * (18 + lane * 7), ty],
    [tx, ty]
  ])
}
type Camera = Position & { z: number }
export function Graph() {
  const { file, scope, go, select, agentOpen, showAgent } = useCase()
  const [mode, setMode] = useState<'focus' | 'detail'>('focus')
  const [selection, setSelection] = useState<string>()
  const [focus, setFocus] = useState<string>()
  const [hover, setHover] = useState<string>()
  const [filter, setFilter] = useState('')
  const [camera, setCamera] = useState<Camera>({ x: 0, y: 0, z: 1 })
  const [dragging, setDragging] = useState(false)
  const [size, setSize] = useState({ w: 0, h: 0 })
  const root = useRef<HTMLDivElement>(null)
  const drag = useRef<(Position & { start: Camera; pointer: number }) | null>(null)
  const graph = useMemo(() => buildGraph(file, scope, mode), [file, scope, mode])
  function related(node: string) {
    return new Set([
      node,
      ...graph.edges.filter((e) => e.from === node || e.to === node).flatMap((e) => [e.to, e.from])
    ])
  }
  const pick = focus ? related(focus) : undefined
  const visible = graph.nodes.filter((n) => !pick || pick.has(n.id))
  const view = layout(visible)
  const edges = graph.edges.filter((e) => view.map.has(e.from) && view.map.has(e.to))
  const selected = view.map.get(selection ?? '')
  const selectedEdge = edges.find((e) => e.id === selection)
  const active = hover ?? selection
  const activeEdge = edges.find((e) => e.id === active)
  const highlight = activeEdge ? new Set([activeEdge.from, activeEdge.to]) : active ? related(active) : null
  const query = filter.trim().toLowerCase()
  const matches = (n: GraphNode) =>
    [n.title, n.subtitle, n.detail, ...n.refs].join(' ').toLowerCase().includes(query)
  const hits = visible.filter(matches)
  const fit = useCallback(() => {
    const z = Math.max(0.13, Math.min(1.18, size.w / view.width, size.h / view.height))
    setCamera({ x: (size.w - view.width * z) / 2, y: (size.h - view.height * z) / 2, z })
  }, [size.h, size.w, view.height, view.width])
  useEffect(() => {
    setSelection(undefined)
    setFocus(undefined)
    setHover(undefined)
    setFilter('')
  }, [scope, file.id, mode])
  useEffect(() => {
    if (!root.current) return
    const ro = new ResizeObserver(([r]) => {
      if (r) setSize({ w: r.contentRect.width, h: r.contentRect.height })
    })
    ro.observe(root.current)
    return () => ro.disconnect()
  }, [graph.nodes.length > 0])
  useEffect(() => fit(), [fit, focus, mode, scope])
  const zoom = useCallback(
    (factor: number, x = size.w / 2, y = size.h / 2) => {
      setCamera((c) => {
        const z = Math.max(0.13, Math.min(2.1, c.z * factor))
        return { z, x: x - ((x - c.x) * z) / c.z, y: y - ((y - c.y) * z) / c.z }
      })
    },
    [size]
  )
  useEffect(() => {
    const el = root.current
    if (!el) return
    const wheel = (e: WheelEvent) => {
      e.preventDefault()
      const r = el.getBoundingClientRect()
      if (e.shiftKey || Math.abs(e.deltaX) > 4) setCamera((c) => ({ ...c, x: c.x - (e.deltaX || e.deltaY) }))
      else zoom(Math.exp(-e.deltaY * 0.0015), e.clientX - r.left, e.clientY - r.top)
    }
    el.addEventListener('wheel', wheel, { passive: false })
    return () => el.removeEventListener('wheel', wheel)
  }, [zoom])
  function begin(e: PointerEvent<HTMLDivElement>) {
    if ((e.button !== 0 && e.button !== 1) || (e.target as Element).closest('button,path[data-edge],input')) return
    e.currentTarget.setPointerCapture(e.pointerId)
    drag.current = { pointer: e.pointerId, x: e.clientX, y: e.clientY, start: camera }
    setDragging(true)
  }
  function move(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current
    if (!d || d.pointer !== e.pointerId) return
    setCamera({ ...d.start, x: d.start.x + e.clientX - d.x, y: d.start.y + e.clientY - d.y })
  }
  function end(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current
    if (!d) return
    if (Math.hypot(d.x - e.clientX, d.y - e.clientY) < 3) setSelection(undefined)
    setDragging(false)
    drag.current = null
  }
  function center(n: GraphNode) {
    const z = Math.max(1, camera.z)
    setCamera({ z, x: size.w / 2 - (pos(n).x + W / 2) * z, y: size.h / 2 - (pos(n).y + H / 2) * z })
    setSelection(n.id)
  }
  function matchNext() {
    const i = hits.findIndex((n) => n.id === selection)
    const next = hits[(i + 1) % hits.length]
    if (next) center(view.map.get(next.id)!)
  }
  const info = selected ?? selectedEdge
  if (!graph.nodes.length)
    return (
      <Empty
        icon={Network}
        title="暂时没有可连接的证据"
        detail="读取到现场和模块后，此处将按可核验的关系展示。"
        action={<Button onClick={() => go('records')}>查看采集记录</Button>}
      />
    )
  return (
    <div className="graph-page" data-testid="graph-page">
      <div className="graph-toolbar">
        <div className="segmented">
          {(['focus', 'detail'] as const).map((k) => (
            <button key={k} className={mode === k ? 'selected' : ''} onClick={() => setMode(k)}>
              {k === 'focus' ? '关键路径' : '展开细节'}
            </button>
          ))}
        </div>
        <span className="graph-count">
          {visible.length} 个节点 · {edges.length} 条关联
          {graph.omitted ? ' · 另有 ' + graph.omitted + ' 项未展开' : ''}
        </span>
        <div className="grow" />
        <label className="search-input">
          <Search size={15} />
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') matchNext()
            }}
            placeholder="查找节点或编号"
          />
          {query && <button onClick={matchNext}>{hits.length} 项</button>}
        </label>
        <Button
          size="sm"
          kind="ghost"
          title="收起或展开调查助手"
          icon={Columns3}
          onClick={() => showAgent(!agentOpen)}
        />
      </div>
      <div
        className={cn('canvas', dragging && 'dragging')}
        ref={root}
        onPointerDown={begin}
        onPointerMove={move}
        onPointerUp={end}
        onPointerCancel={end}
        style={{ backgroundPosition: camera.x + 'px ' + camera.y + 'px' }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            setSelection(undefined)
            setFocus(undefined)
          }
        }}
      >
        <div
          className="map"
          style={{
            width: view.width,
            height: view.height,
            transform: `translate(${camera.x}px,${camera.y}px) scale(${camera.z})`
          }}
        >
          <svg
            viewBox={`0 0 ${view.width} ${view.height}`}
            width={view.width}
            height={view.height}
            className="paths"
          >
            {edges.map((e, i) => {
              const a = view.map.get(e.from)!,
                b = view.map.get(e.to)!
              const hot = active === e.id || active === e.from || active === e.to
              const d = route(a, b, i)
              return (
                <g key={e.id} className={cn('edge', 'edge-' + e.level, !!active && !hot && 'dim', hot && 'hot')}>
                  <path d={d} fill="none" className="wire" />
                  <path
                    d={d}
                    fill="none"
                    stroke="transparent"
                    strokeWidth={15}
                    data-edge={e.id}
                    role="button"
                    aria-label={e.label}
                    tabIndex={0}
                    onClick={() => setSelection(e.id)}
                    onMouseEnter={() => setHover(e.id)}
                    onMouseLeave={() => setHover(undefined)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') setSelection(e.id)
                    }}
                  >
                    <title>{e.label + ' · ' + e.detail}</title>
                  </path>
                </g>
              )
            })}
          </svg>
          {view.placed.map((n) => {
            const [label, Icon, hue] = types[n.kind]
            const dim = (highlight && !highlight.has(n.id)) || (!!query && !matches(n))
            return (
              <button
                key={n.id}
                type="button"
                data-node={n.id}
                className={cn(
                  'graph-node',
                  'color-' + hue,
                  'level-' + n.level,
                  selection === n.id && 'selected',
                  dim && 'dim',
                  !!query && matches(n) && 'found'
                )}
                style={{ left: n.x, top: n.y, width: W, height: H }}
                onMouseEnter={() => setHover(n.id)}
                onMouseLeave={() => setHover(undefined)}
                onClick={() => setSelection(n.id)}
                onDoubleClick={() => center(n)}
                title={n.detail}
              >
                <div className="node-kind">
                  <Icon size={15} />
                  {label}
                  <span>{n.target === 'all' ? n.refs.length + ' 证据' : n.target}</span>
                </div>
                <strong>{n.title}</strong>
                <small className={n.subtitle.startsWith('0x') ? 'mono' : ''}>{n.subtitle}</small>
              </button>
            )
          })}
        </div>
        {focus && (
          <Button kind="soft" className="focus-back" icon={RotateCcw} onClick={() => setFocus(undefined)}>
            还原全图
          </Button>
        )}
        {activeEdge && <div className="edge-caption">{activeEdge.label}</div>}
        <div className="canvas-buttons">
          <Button kind="ghost" size="sm" title="缩小" icon={Minus} onClick={() => zoom(0.82)} />
          <button onClick={() => zoom(1 / camera.z)} title="原始大小">
            {Math.round(camera.z * 100)}%
          </button>
          <Button kind="ghost" size="sm" title="放大" icon={Plus} onClick={() => zoom(1.22)} />
          <Button kind="ghost" size="sm" title="适应窗口" icon={Maximize} onClick={fit} />
        </div>
        <div className="legend">
          {Object.entries(levels)
            .filter(
              ([key]) => graph.nodes.some((n) => n.level === key) || graph.edges.some((e) => e.level === key)
            )
            .map(([k, [label]]) => (
              <span key={k}>
                <i className={'edge-' + k} />
                {label}
              </span>
            ))}
        </div>
      </div>
      <div className="inspection">
        {info ? (
          <div className="inspect-data">
            <div className="inline">
              <Hint tone={levels[info.level][1]}>{levels[info.level][0]}</Hint>
              <b>{selected?.title ?? selectedEdge?.label}</b>
              <div className="grow" />
              {selected && (
                <Button
                  icon={Focus}
                  size="sm"
                  kind="ghost"
                  onClick={() => setFocus(selected.id === focus ? undefined : selected.id)}
                >
                  {selected.id === focus ? '还原' : '聚焦关联'}
                </Button>
              )}
              {selected?.target && selected.target !== 'all' && scope === 'all' && (
                <Button size="sm" kind="ghost" onClick={() => select(selected.target)}>
                  进入样本 {selected.target}
                </Button>
              )}
              <Button size="sm" kind="ghost" title="取消选择" icon={X} onClick={() => setSelection(undefined)} />
            </div>
            {selectedEdge && (
              <div className="inline edge-endpoints">
                <Link2 size={14} />
                {view.map.get(selectedEdge.from)?.title}
                <ArrowRight size={14} />
                {view.map.get(selectedEdge.to)?.title}
              </div>
            )}
            <p>{info.detail}</p>
            <Refs ids={info.refs} limit={10} />
          </div>
        ) : (
          <div className="inspect-guide">
            <MousePointer2 size={20} />
            <div>
              <b>选择节点或连线，查看它的依据</b>
              <p>拖动画布平移，滚轮缩放，双击定位。观察到的关联不能单独证明因果。</p>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
