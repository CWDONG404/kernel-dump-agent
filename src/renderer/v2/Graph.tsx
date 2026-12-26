import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent
} from 'react'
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
  Tags,
  ScanSearch,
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
import { layoutGraph, W, H, type Scene, type Placed, type Position } from '../../shared/v2/layout'
import { detailFrame } from '../../shared/v2/viewport'
import { locatePoint, revealNode } from './graph-camera'
import { inspectorRefs } from './graph-inspector'
import { Button, cn, Empty, Hint, Refs, useCase, type Tone } from './common'

const types: Record<NodeKind, [string, LucideIcon, string]> = {
  bugcheck: ['诊断码', Bug, 'coral'],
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
type Camera = Position & { z: number }
type Size = { w: number; h: number }

function Navigator({
  scene,
  size,
  camera,
  selection,
  pan
}: {
  scene: Scene
  size: Size
  camera: Camera
  selection?: string
  pan: (camera: Camera) => void
}) {
  const { width, height, paths, placed } = scene
  const { z, x, y } = camera
  function move(e: PointerEvent<SVGSVGElement>) {
    // 全景与详情共用底栏。按 SVG 的真实比例换算，避免把留白也算作图谱坐标。
    const matrix = e.currentTarget.getScreenCTM()
    if (!matrix) return
    const point = new DOMPoint(e.clientX, e.clientY).matrixTransform(matrix.inverse())
    pan(locatePoint(size, scene, z, point))
  }
  return (
    <div className="graph-locator">
      <svg
        data-testid="graph-locator"
        aria-label="图谱全景，点选或拖动以定位"
        role="img"
        viewBox={'0 0 ' + width + ' ' + height}
        preserveAspectRatio="xMidYMid meet"
        onPointerDown={(e) => {
          e.stopPropagation()
          e.currentTarget.setPointerCapture(e.pointerId)
          move(e)
        }}
        onPointerMove={(e) => {
          if (e.currentTarget.hasPointerCapture(e.pointerId)) move(e)
        }}
      >
        {paths.map((e) => (
          <path key={e.id} d={e.path} className={'edge-' + e.level} fill="none" />
        ))}
        {placed.map((n) => (
          <rect
            key={n.id}
            x={n.x}
            y={n.y}
            width={W}
            height={H}
            rx={13}
            className={cn('color-' + types[n.kind][2], 'level-' + n.level, n.id === selection && 'selected')}
          />
        ))}
        <rect x={-x / z} y={-y / z} width={size.w / z} height={size.h / z} rx={8} className="location" />
      </svg>
    </div>
  )
}

export function Graph() {
  const { file, scope, go, select, agentOpen, showAgent, pairKey, modal } = useCase()
  const [mode, setMode] = useState<'focus' | 'detail'>('focus')
  const [selection, setSelection] = useState<string>()
  const manual = useRef(false)
  const [labels, setLabels] = useState(true)
  const [latest, setLatest] = useState(false)
  const [overview, setOverview] = useState(false)
  const [framed, setFramed] = useState(false)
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
  const view = useMemo(() => {
    const pick = focus && graph.nodes.some((n) => n.id === focus) ? related(focus) : undefined
    const visible = graph.nodes.filter((n) => !pick || pick.has(n.id))
    return layoutGraph(visible, graph.edges)
  }, [graph, focus])
  const { placed: visible, paths: edges } = view
  const selected = view.map.get(selection ?? '')
  const selectedEdge = edges.find((e) => e.id === selection)
  const active = framed ? selection : (hover ?? selection)
  const activeEdge = edges.find((e) => e.id === active)
  const highlight = activeEdge ? new Set([activeEdge.from, activeEdge.to]) : active ? related(active) : null
  const recent = new Set(
    file.turns
      .at(-1)
      ?.steps.filter((s) => s.source === 'new' || s.source === 'replay')
      .flatMap((s) => s.refs) ?? []
  )
  const changed = (entry: { refs: string[] }) => entry.refs.some((id) => recent.has(id))
  const query = filter.trim().toLowerCase()
  const matches = (n: GraphNode) =>
    [n.title, n.subtitle, n.detail, ...n.refs].join(' ').toLowerCase().includes(query)
  const hits = visible.filter(matches)
  const fit = useCallback(
    (whole = false) => {
      if (!size.w || !size.h) return
      const wide = Math.min(1.16, size.w / view.width)
      // 控件位于画布之外，ResizeObserver 返回的宽高都可以用于布局。
      const all = Math.max(0.08, Math.min(wide, size.h / view.height))
      const frame =
        !whole && !focus && mode === 'focus' && selection && all < 0.78
          ? detailFrame(view, selection, size)
          : undefined
      setFramed(!!frame)
      if (frame) {
        setCamera(frame)
        return
      }
      const detailed = !whole && mode === 'detail' && !focus
      const z = detailed ? Math.max(0.84, wide) : all
      const x = Math.max(0, (size.w - view.width * z) / 2)
      const y = Math.max(0, (size.h - view.height * z) / 2)
      setCamera(detailed && selected ? revealNode({ x, y, z }, size, selected) : { x, y, z })
    },
    [size, view, mode, focus, selection, selected]
  )
  useEffect(() => {
    setSelection(undefined)
    setFocus(undefined)
    setHover(undefined)
    setFilter('')
    setLatest(false)
  }, [scope, file.id, mode])
  useEffect(() => {
    if (!root.current) return
    const ro = new ResizeObserver(([r]) => {
      if (r) setSize({ w: r.contentRect.width, h: r.contentRect.height })
    })
    ro.observe(root.current)
    return () => ro.disconnect()
  }, [graph.nodes.length > 0])
  useEffect(() => {
    manual.current = false
    setOverview(false)
  }, [scope, file.id, focus, mode])
  useEffect(() => {
    if (!manual.current) fit(overview)
  }, [fit, overview, scope, file.id])
  const clipped =
    view.height * camera.z > size.h + 1 ||
    view.width * camera.z > size.w + 1 ||
    camera.y < -2 ||
    camera.x < -2 ||
    camera.x + view.width * camera.z > size.w + 2 ||
    camera.y + view.height * camera.z > size.h + 2
  function pan(c: Camera) {
    manual.current = true
    setFramed(false)
    setCamera(c)
  }
  const zoom = useCallback(
    (factor: number, x = size.w / 2, y = size.h / 2) => {
      manual.current = true
      setFramed(false)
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
      manual.current = true
      setFramed(false)
      if (e.shiftKey || Math.abs(e.deltaX) > 4) setCamera((c) => ({ ...c, x: c.x - (e.deltaX || e.deltaY) }))
      else zoom(Math.exp(-e.deltaY * 0.0015), e.clientX - r.left, e.clientY - r.top)
    }
    el.addEventListener('wheel', wheel, { passive: false })
    return () => el.removeEventListener('wheel', wheel)
  }, [zoom])
  function begin(e: PointerEvent<HTMLDivElement>) {
    if ((e.button !== 0 && e.button !== 1) || (e.target as Element).closest('button,[data-edge],.edge,input'))
      return
    e.currentTarget.setPointerCapture(e.pointerId)
    drag.current = { pointer: e.pointerId, x: e.clientX, y: e.clientY, start: camera }
    setDragging(true)
  }
  function move(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current
    if (!d || d.pointer !== e.pointerId) return
    pan({ ...d.start, x: d.start.x + e.clientX - d.x, y: d.start.y + e.clientY - d.y })
  }
  function end(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current
    if (!d) return
    if (Math.hypot(d.x - e.clientX, d.y - e.clientY) < 3) setSelection(undefined)
    setDragging(false)
    drag.current = null
  }
  function center(n: Placed) {
    const z = Math.max(1, camera.z)
    pan({ z, x: size.w / 2 - (n.x + W / 2) * z, y: size.h / 2 - (n.y + H / 2) * z })
    setSelection(n.id)
  }
  function matchNext() {
    const i = hits.findIndex((n) => n.id === selection)
    const next = hits[(i + 1) % hits.length]
    if (next) center(view.map.get(next.id)!)
  }
  function jump(n: Placed) {
    const z = Math.min(1.1, Math.max(0.84, size.w / view.width))
    const y = Math.min(size.h * 0.42, (n.y + H / 2) * z) - (n.y + H / 2) * z
    pan({ x: Math.max(0, (size.w - view.width * z) / 2), y, z })
    setSelection(n.id)
  }
  function ensure(n: Placed) {
    const x = camera.x + n.x * camera.z,
      y = camera.y + n.y * camera.z
    if (x < 4 || x + W * camera.z > size.w - 4 || y < 4 || y + H * camera.z > size.h - 4) center(n)
  }
  function navigate(e: KeyboardEvent<HTMLDivElement>) {
    const direction = { ArrowLeft: [1, 0], ArrowRight: [-1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] }[e.key]
    if (direction) {
      e.preventDefault()
      pan({ ...camera, x: camera.x + direction[0]! * 70, y: camera.y + direction[1]! * 70 })
    }
    if (e.key === 'Escape') {
      setSelection(undefined)
      setFocus(undefined)
    }
  }
  const pair =
    selected?.kind === 'comparison'
      ? file.judgments.at(-1)?.pairs.find((p) => selected.id === 'graph-all-pair-' + p.left + '-' + p.right)
      : undefined
  const moduleItem =
    selected?.kind === 'module' && selected.target !== 'all'
      ? file.samples
          .find((s) => s.id === selected.target)
          ?.modules.find((m) => 'graph-' + selected.target + '-module-' + m.id === selected.id)
      : undefined
  const info = selected ?? selectedEdge
  const ordered = pair && selected ? inspectorRefs(file, graph, pair, selected.refs) : undefined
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
        {recent.size > 0 && visible.some(changed) && (
          <button
            className={cn('graph-toggle', latest && 'enabled')}
            aria-pressed={latest}
            onClick={() => setLatest(!latest)}
            aria-label="突出最近补查"
            title="高亮最近一轮补查所涉及的记录"
          >
            <ScanSearch size={15} />
            <span>最近补查</span>
          </button>
        )}
        <button
          className={cn('graph-toggle', labels && 'enabled')}
          aria-pressed={labels}
          onClick={() => setLabels(!labels)}
          title="显示连线文字"
          aria-label="显示连线文字"
        >
          <Tags size={15} />
        </button>
        <label className="search-input">
          <Search size={15} />
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) matchNext()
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
        role="region"
        aria-label="故障证据关系，可用方向键移动"
        tabIndex={0}
        onPointerDown={begin}
        onPointerMove={move}
        onPointerUp={end}
        onPointerCancel={end}
        style={{ backgroundPosition: camera.x + 'px ' + camera.y + 'px' }}
        onKeyDown={navigate}
      >
        <div
          className="map"
          style={{
            width: view.width,
            height: view.height,
            transform: `translate(${camera.x}px,${camera.y}px) scale(${camera.z})`
          }}
        >
          {mode === 'detail' &&
            view.bands.length > 1 &&
            view.bands.map((b) => (
              <div key={b.id} className="sample-band" style={{ top: b.y, height: b.height }}>
                <b>样本 {b.id}</b>
              </div>
            ))}
          <svg
            viewBox={`0 0 ${view.width} ${view.height}`}
            width={view.width}
            height={view.height}
            className="paths"
          >
            {edges.map((e) => {
              const hot = active === e.id || active === e.from || active === e.to
              const d = e.path
              const from = e.points[0]!,
                to = e.points.at(-1)!
              const previous = e.points.at(-2)!
              const angle = to.x === previous.x ? (to.y > previous.y ? 90 : -90) : to.x > previous.x ? 0 : 180
              const label = e.caption
              return (
                <g
                  key={e.id}
                  className={cn(
                    'edge',
                    'edge-' + e.level,
                    ((!!active && !hot) || (!active && latest && !changed(e))) && 'dim',
                    (hot || (latest && changed(e))) && 'hot'
                  )}
                  onMouseEnter={() => setHover(e.id)}
                  onMouseLeave={() => setHover(undefined)}
                  onClick={() => setSelection(e.id)}
                >
                  <path d={d} fill="none" className="wire" />
                  <circle cx={from.x} cy={from.y} r={2.7} className="origin" />
                  <path
                    className="arrow"
                    transform={`translate(${to.x} ${to.y}) rotate(${angle})`}
                    d="M0 0l-8 -4v8Z"
                  />
                  {label && labels && camera.z >= 0.57 && (
                    <g className="route-label" transform={`translate(${label.x},${label.y})`} aria-hidden>
                      <rect x={-label.width / 2} y={-10} width={label.width} height={20} rx={5} />
                      <text textAnchor="middle" y={4}>
                        {e.label}
                      </text>
                    </g>
                  )}
                  <path
                    d={d}
                    fill="none"
                    stroke="transparent"
                    strokeWidth={15}
                    data-edge={e.id}
                    role="button"
                    aria-label={
                      view.map.get(e.from)!.title + ' · ' + e.label + ' · ' + view.map.get(e.to)!.title
                    }
                    tabIndex={0}
                    onFocus={(event) => {
                      if (event.currentTarget.matches(':focus-visible')) ensure(view.map.get(e.to)!)
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault()
                        setSelection(e.id)
                      }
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
            const dim =
              (highlight && !highlight.has(n.id)) ||
              (!!query && !matches(n)) ||
              (!highlight && latest && !changed(n))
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
                  latest && changed(n) && 'changed',
                  n.kind === 'comparison' &&
                    pairKey === n.title.replace(' / ', '') &&
                    !selection &&
                    'tracked',
                  dim && 'dim',
                  !!query && matches(n) && 'found'
                )}
                style={{ left: n.x, top: n.y, width: W, height: H }}
                onMouseEnter={() => setHover(n.id)}
                onMouseLeave={() => setHover(undefined)}
                onClick={() => setSelection(n.id)}
                onFocus={(event) => {
                  if (event.currentTarget.matches(':focus-visible')) ensure(n)
                }}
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
      </div>
      <div className="graph-footer">
        <div
          className="graph-controls"
          data-testid="graph-controls"
          role="group"
          aria-label="图谱视图"
          onKeyDown={navigate}
        >
          <div className="canvas-buttons">
            <Button kind="ghost" size="sm" title="缩小" icon={Minus} onClick={() => zoom(0.82)} />
            <button onClick={() => zoom(1 / camera.z)} title="原始大小">
              {Math.round(camera.z * 100)}%
            </button>
            <Button kind="ghost" size="sm" title="放大" icon={Plus} onClick={() => zoom(1.22)} />
            <Button
              kind="ghost"
              size="sm"
              title="适应窗口"
              icon={Maximize}
              onClick={() => {
                manual.current = false
                setOverview(true)
                fit(true)
              }}
            />
          </div>
          {focus && (
            <Button size="sm" kind="soft" icon={RotateCcw} onClick={() => setFocus(undefined)}>
              还原全图
            </Button>
          )}
          {mode === 'detail' && view.bands.length > 1 && !focus && (
            <div className="graph-jumps" role="group" aria-label="定位样本">
              <span>定位</span>
              {view.bands.map((b) => (
                <button
                  type="button"
                  key={b.id}
                  title={'定位样本 ' + b.id}
                  aria-label={'定位样本 ' + b.id}
                  onClick={() => jump(b.anchor)}
                >
                  {b.id}
                </button>
              ))}
            </div>
          )}
          <div className="legend" role="group" aria-label="证据图例" data-testid="graph-legend">
            {Object.entries(levels)
              .filter(
                ([key]) =>
                  graph.nodes.some((n) => n.level === key) || graph.edges.some((e) => e.level === key)
              )
              .map(([k, [label]]) => (
                <span key={k}>
                  <svg width="22" height="6" className={'edge-' + k} aria-hidden="true">
                    <path d="M0 3H22" />
                  </svg>
                  {label}
                </span>
              ))}
          </div>
        </div>
        <div className="inspection">
          {info ? (
            <div className="inspect-data">
              <div className="inline wrap">
                <Hint tone={levels[info.level][1]}>{levels[info.level][0]}</Hint>
                <b>{selected?.title ?? selectedEdge?.label}</b>
                <div className="grow" />
                {framed && (
                  <Button
                    size="sm"
                    kind="soft"
                    icon={RotateCcw}
                    onClick={() => {
                      manual.current = false
                      setSelection(undefined)
                      setHover(undefined)
                      setOverview(false)
                    }}
                  >
                    返回全览
                  </Button>
                )}
                {pair && (
                  <Button
                    size="sm"
                    kind="soft"
                    icon={ArrowLeftRight}
                    onClick={() => go('compare', 'all', pair.left + pair.right)}
                  >
                    对比 {pair.left} / {pair.right}
                  </Button>
                )}
                {selected && moduleItem && selected.target !== 'all' && (
                  <Button
                    size="sm"
                    kind="soft"
                    onClick={() =>
                      modal('module', moduleItem.id, selected.target === 'all' ? undefined : selected.target)
                    }
                  >
                    核对模块
                  </Button>
                )}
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
                <Button
                  size="sm"
                  kind="ghost"
                  title="取消选择"
                  icon={X}
                  onClick={() => setSelection(undefined)}
                />
              </div>
              {selectedEdge && (
                <div className="inline edge-endpoints">
                  <Link2 size={14} />
                  <button className="link" onClick={() => center(view.map.get(selectedEdge.from)!)}>
                    {view.map.get(selectedEdge.from)?.title}
                  </button>
                  <ArrowRight size={14} />
                  <button className="link" onClick={() => center(view.map.get(selectedEdge.to)!)}>
                    {view.map.get(selectedEdge.to)?.title}
                  </button>
                </div>
              )}
              <p>{info.detail}</p>
              {ordered?.handoff && pair ? (
                <div className="inline wrap" data-testid="graph-handoff-refs">
                  <small className="muted">先看 {pair.left} / {pair.right} 交接</small>
                  <Refs ids={ordered.ids} limit={10} />
                </div>
              ) : <Refs ids={info.refs} limit={10} />}
            </div>
          ) : (
            <div className="inspect-guide">
              <MousePointer2 size={20} />
              <div>
                <b>
                  {activeEdge
                    ? levels[activeEdge.level][0] + ' · ' + activeEdge.label
                    : '选择节点或连线，查看它的依据'}
                </b>
                <p>拖动平移，滚轮缩放，双击定位。箭头从记录指向它描述的对象，不能单独证明因果。</p>
              </div>
            </div>
          )}
        </div>
        {clipped && !focus && !framed && (
          <Navigator scene={view} size={size} camera={camera} selection={selection} pan={pan} />
        )}
      </div>
    </div>
  )
}
