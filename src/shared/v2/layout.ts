import type { GraphEdge, GraphNode } from './graph'
import type { Target } from './case'

export const W = 184
export const H = 82
const PAD = 50
const STEP = 146
const GAP = 88
const STRIDE = W + GAP
export type Position = { x: number; y: number }
export type Placed = GraphNode & Position
export interface Route extends GraphEdge {
  points: Position[]
  path: string
  caption?: Position & { width: number }
}
type Band = { id: Target; y: number; height: number; anchor: Placed }
export type Scene = ReturnType<typeof layoutGraph>

const mean = (items: number[], fallback: number) =>
  items.length ? items.reduce((a, b) => a + b, 0) / items.length : fallback
const ordered = <T>(xs: T[], priority: (value: T) => number) =>
  xs.slice().sort((a, b) => priority(a) - priority(b))

// 行、列都是离散坐标。样本从上到下独立排布，共同对照使用最右侧独立列。
// 缺失的实体保持空缺，布局不添加推断关系或为了画线合并同名模块。
export function layoutGraph(nodes: GraphNode[], input: GraphEdge[]) {
  const ids = new Set(nodes.map((n) => n.id))
  const edges = input.filter((e) => ids.has(e.from) && ids.has(e.to))
  const parents = new Map(nodes.map((n) => [n.id, edges.filter((e) => e.to === n.id).map((e) => e.from)]))
  const subjectNodes = nodes.filter((n) => n.target !== 'all')
  const shared = nodes.filter((n) => n.target === 'all')
  const cols = [...new Set(subjectNodes.map((n) => n.column))].sort((a, b) => a - b)
  const subjects = [...new Set(subjectNodes.map((n) => n.target as Target))].sort()
  const map = new Map<string, Placed>()
  const bands: Band[] = []
  const columnCount = Math.max(1, cols.length + Number(shared.length > 0))
  const width = 2 * PAD + columnCount * STRIDE - GAP
  const row = (index: number) => PAD + STEP * index
  const yParent = (node: GraphNode, fallback: number) =>
    mean(
      (parents.get(node.id) ?? []).flatMap((id) => (map.has(id) ? [map.get(id)!.y] : [])),
      fallback
    )
  let cursor = 0
  for (const target of subjects) {
    const groups = cols.map((col) => subjectNodes.filter((n) => n.target === target && n.column === col))
    const count = Math.max(1, ...groups.map((g) => g.length))
    let anchor: Placed | undefined
    for (const [index, group] of groups.entries()) {
      const desired = (n: GraphNode) => yParent(n, row(cursor + Math.floor(Math.min(3, count - 1) / 2)))
      const sorted = ordered(group, desired)
      let next = cursor
      for (const [i, node] of sorted.entries()) {
        const preferred = Math.round((desired(node) - PAD) / STEP)
        const line = Math.max(next, Math.min(cursor + count - group.length + i, preferred))
        const placed = { ...node, x: PAD + index * STRIDE, y: row(line) }
        map.set(node.id, placed)
        if (!anchor || node.kind === 'bugcheck') anchor = placed
        next = line + 1
      }
    }
    if (anchor) bands.push({ id: target, y: row(cursor) - STEP / 2 + H / 2, height: count * STEP, anchor })
    cursor += count
  }
  const heightRows = Math.max(1, cursor, shared.length)
  const desired = (n: GraphNode) => yParent(n, row(heightRows - 1) / 2)
  let next = 0
  for (const [i, n] of ordered(shared, desired).entries()) {
    const line = Math.max(next, Math.min(heightRows - shared.length + i, Math.round((desired(n) - PAD) / STEP)))
    map.set(n.id, { ...n, x: PAD + cols.length * STRIDE, y: row(line) })
    next = line + 1
  }
  const height = row(heightRows - 1) + H + PAD
  const placed = [...map.values()]
  return { placed, map, bands, width, height, paths: routeEdges(edges, map, placed, heightRows) }
}

function roundCorners(points: Position[]) {
  function approach(v: Position, t: Position) {
    const dx = t.x - v.x,
      dy = t.y - v.y
    const f = Math.min(0.5, 10 / Math.max(0.01, Math.hypot(dx, dy)))
    return v.x + f * dx + ',' + (v.y + f * dy)
  }
  let d = 'M' + points[0]!.x + ',' + points[0]!.y
  for (let i = 1; i < points.length - 1; i++) {
    const p = points[i]!
    d += ' L' + approach(p, points[i - 1]!) + ' Q' + p.x + ',' + p.y + ' ' + approach(p, points[i + 1]!)
  }
  const end = points.at(-1)!
  return d + ' L' + end.x + ',' + end.y
}

// 线段只使用列间轨道和行间留白。为每个端点分配独立端口，避免多条线在同一出口重叠。
function routeEdges(edges: GraphEdge[], map: Map<string, Placed>, placed: Placed[], count: number): Route[] {
  const used: { start: number; end: number; y: number }[] = []
  const boxes: { x: number; y: number; width: number }[] = []
  const origin = (e: GraphEdge) => map.get(e.from)!
  const dest = (e: GraphEdge) => map.get(e.to)!
  const side = (e: GraphEdge, out: boolean) => (out ? origin(e).x <= dest(e).x : origin(e).x >= dest(e).x)
  function port(e: GraphEdge, out: boolean) {
    const n = out ? origin(e) : dest(e)
    const right = side(e, out)
    const neighbors = edges.filter(
      (other) =>
        (origin(other) === n && side(other, true) === right) || (dest(other) === n && side(other, false) === right)
    )
    const far = (t: GraphEdge) => (origin(t) === n ? dest(t) : origin(t))
    const index = ordered(neighbors, (t) => far(t).y + (far(t).x - n.x) / 1e4).indexOf(e)
    const offset = (index - (neighbors.length - 1) / 2) * Math.min(12, 50 / Math.max(1, neighbors.length - 1))
    return { x: n.x + (right ? W : 0), y: n.y + H / 2 + offset }
  }
  const routes = edges.map((edge, index) => {
    const a = origin(edge),
      b = dest(edge)
    const p = port(edge, true),
      q = port(edge, false)
    const dx = Math.sign(b.x - a.x)
    const distance = Math.abs(b.x - a.x)
    if (!dx && Math.abs(a.y - b.y) === STEP) {
      // 相邻的父子项沿纵向直接连接，以免误看成从右侧模块指向栈帧。
      const down = b.y > a.y
      const points = [
        { x: a.x + W / 2, y: a.y + (down ? H : 0) },
        { x: b.x + W / 2, y: b.y + (down ? 0 : H) }
      ]
      return { ...edge, points, path: roundCorners(points) }
    }
    const points = [p]
    const add = (x: number, y: number) => {
      const last = points.at(-1)!
      if (x !== last.x || y !== last.y) points.push({ x, y })
    }
    const track = index % 5
    if (!dx) {
      const x = p.x + 20 + track * 5
      add(x, p.y)
      add(x, q.y)
    } else if (distance === STRIDE) {
      const x = p.x + dx * (GAP / 2 + (track - 2) * 6)
      if (a.y !== b.y || Math.abs(p.y - q.y) >= 12) {
        add(x, p.y)
        add(x, q.y)
      }
    } else {
      const ox = p.x + dx * (16 + track * 6),
        tx = q.x - dx * (19 + ((track + 2) % 5) * 6)
      const start = Math.min(ox, tx),
        end = Math.max(ox, tx)
      const risk = (y: number) => used.some((s) => s.end > start && s.start < end && Math.abs(y - s.y) < 5)
      const candidates = Array.from({ length: count + 1 }, (_, i) => PAD + H / 2 + (i - 0.5) * STEP).flatMap(
        (mid) => [0, -7, 7, -14, 14].map((offset) => mid + offset)
      )
      // 如果中间列是空白，可以直接从样本行穿过。
      if (!placed.some((n) => n.x + W > start && n.x < end && p.y > n.y - 12 && p.y < n.y + H + 12))
        candidates.push(p.y)
      const cost = (y: number) =>
        Math.abs(y - p.y) +
        Math.abs(q.y - y) +
        Math.abs(y - p.y) * 0.12 +
        (risk(y) ? 500 : 0) +
        (a.kind === 'queue' && y < p.y ? 18 : 0) +
        (a.kind === 'irp' && a.y === b.y && y > p.y ? 60 : 0)
      const y = candidates.reduce((best, y) => (cost(y) < cost(best) ? y : best))
      used.push({ start, end, y })
      add(ox, p.y)
      add(ox, y)
      add(tx, y)
      add(tx, q.y)
    }
    add(q.x, q.y)
    const path =
      points.length === 2 && p.y !== q.y
        ? 'M' +
          p.x +
          ',' +
          p.y +
          ' C' +
          (p.x + q.x) / 2 +
          ',' +
          p.y +
          ' ' +
          (p.x + q.x) / 2 +
          ',' +
          q.y +
          ' ' +
          q.x +
          ',' +
          q.y
        : roundCorners(points)
    return { ...edge, points, path }
  })
  // 标签必须能完整放下，且不与节点或已放置的标签重叠。其余关系仍可点选或通过键盘查看。
  const wires = routes.flatMap((r) => r.points.slice(1).map((q, i) => ({ id: r.id, p: r.points[i]!, q })))
  return routes.map((r) => {
    const width = Math.ceil([...r.label].reduce((s, c) => s + (c.charCodeAt(0) < 128 ? 7 : 12), 0)) + 10
    const segments = r.points
      .slice(1)
      .map((q, i) => ({ p: r.points[i]!, q }))
      .filter(({ p, q }) => Math.abs(p.y - q.y) < 12 && Math.abs(p.x - q.x) >= width + 14)
    for (const { p, q } of ordered(segments, (s) => -Math.abs(s.q.x - s.p.x))) {
      const x = (p.x + q.x) / 2
      for (const offset of [-14, 14]) {
        const y = (p.y + q.y) / 2 + offset
        if (
          y < 9 ||
          y > PAD + H + (count - 1) * STEP + PAD - 10 ||
          wires.some(
            (s) =>
              s.id !== r.id &&
              Math.max(s.p.x, s.q.x) > x - width / 2 + 3 &&
              Math.min(s.p.x, s.q.x) < x + width / 2 - 3 &&
              Math.max(s.p.y, s.q.y) > y - 9 &&
              Math.min(s.p.y, s.q.y) < y + 9
          ) ||
          placed.some(
            (n) =>
              n.x + W + 4 > x - width / 2 && n.x - 4 < x + width / 2 && n.y + H + 4 > y - 10 && n.y - 4 < y + 10
          ) ||
          boxes.some((b) => Math.abs(b.x - x) < (width + b.width) / 2 + 3 && Math.abs(b.y - y) < 23)
        )
          continue
        const caption = { x, y, width }
        boxes.push(caption)
        return { ...r, caption }
      }
    }
    return r
  })
}
