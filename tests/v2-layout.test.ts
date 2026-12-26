import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { fresh, practice } from '../scripts/v2-harness'
import { Investigator } from '../src/main/v2/agent'
import { buildGraph, type EvidenceGraph } from '../src/shared/v2/graph'
import { H, W, layoutGraph } from '../src/shared/v2/layout'
import { detailFrame } from '../src/shared/v2/viewport'

test('窄窗口选择冲突时，同一布局同时保留两份样本、冲突和连线，过宽邻域优先保留选中节点', async () => {
  const { file, collector } = await practice()
  await new Investigator(collector).ask(
    { goal: '寻找反例', method: 'local', scope: 'all', strategy: 'D3' },
    fresh()
  )
  const graph = buildGraph(file, 'all', 'focus')
  const view = layoutGraph(graph.nodes, graph.edges)
  const target = 'graph-all-pair-B-C'
  const size = { w: 835, h: 306 }
  const frame = detailFrame(view, target, size)!
  assert(frame.z >= 0.88)
  const edges = view.paths.filter((p) => p.to === target)
  assert.equal(edges.length, 2)
  const assertInside = (id: string, cam: typeof frame, box: typeof size) => {
    const n = view.map.get(id)!
    assert(n.x * cam.z + cam.x >= 0 && n.y * cam.z + cam.y >= 0, id)
    assert((n.x + W) * cam.z + cam.x <= box.w && (n.y + H) * cam.z + cam.y <= box.h - 48, id)
  }
  for (const id of [target, ...edges.map((p) => p.from)]) assertInside(id, frame, size)
  for (const path of edges)
    for (const p of path.points) {
      assert(p.x * frame.z + frame.x >= 0 && p.x * frame.z + frame.x <= size.w)
      assert(p.y * frame.z + frame.y >= 0 && p.y * frame.z + frame.y <= size.h - 43)
    }
  const tight = { w: 372, h: 226 }
  for (const n of view.placed) assertInside(n.id, detailFrame(view, n.id, tight)!, tight)
  for (const path of view.paths) assertInside(path.to, detailFrame(view, path.id, tight)!, tight)
  assert.equal(detailFrame(view, 'missing', size), undefined)
})

function geometry({ nodes, edges }: EvidenceGraph) {
  const view = layoutGraph(nodes, edges)
  assert.equal(view.map.size, nodes.length)
  assert.equal(view.placed.length, nodes.length)
  assert.equal(view.paths.length, edges.length)
  for (const n of view.placed) {
    assert(n.x >= 0 && n.y >= 0 && n.x + W <= view.width && n.y + H <= view.height)
    for (const other of view.placed)
      if (n !== other) {
        assert(Math.abs(other.x - n.x) >= W + 10 || Math.abs(other.y - n.y) >= H + 10, '节点相交')
      }
    const band = view.bands.find((b) => b.id === n.target)
    if (n.target !== 'all') assert(band && n.y >= band.y && n.y + H <= band.y + band.height)
  }
  for (const e of view.paths) {
    assert(!/NaN|undefined/.test(e.path))
    const head = view.map.get(e.from)!,
      tail = view.map.get(e.to)!
    const on = (p: { x: number; y: number }, b: { x: number; y: number }) =>
      ((p.x === b.x || p.x === b.x + W) && p.y > b.y && p.y < b.y + H) ||
      ((p.y === b.y || p.y === b.y + H) && p.x === b.x + W / 2)
    assert(on(e.points[0]!, head) && on(e.points.at(-1)!, tail))
    for (const [i, p] of e.points.entries()) {
      assert(p.x >= 0 && p.y >= 0 && p.x < view.width && p.y < view.height)
      if (i === 0) continue
      const q = e.points[i - 1]!
      for (const n of view.placed) {
        // 每个线段的包围矩形均在卡片外。列间短曲线的控制点也在此区域内。
        assert(
          Math.max(p.x, q.x) <= n.x ||
            Math.min(p.x, q.x) >= n.x + W ||
            Math.max(p.y, q.y) <= n.y ||
            Math.min(p.y, q.y) >= n.y + H,
          e.id + ' 穿过 ' + n.id
        )
      }
    }
    if (e.caption) {
      const box = e.caption
      for (const n of view.placed) {
        assert(
          Math.abs(box.x - n.x - W / 2) > (W + box.width) / 2 || Math.abs(box.y - n.y - H / 2) > H / 2 + 9,
          '标题遮挡'
        )
      }
    }
  }
  assert.deepEqual(layoutGraph(nodes, edges), view, '相同证据应得到相同位置和布线')
  return view
}

test('图谱 · 样本各占一行，展开后按样本分区，聚焦任意实体仍可追踪每条连线', async () => {
  const { file, collector } = await practice()
  await new Investigator(collector).ask(
    { goal: '寻找反例', method: 'local', scope: 'all', strategy: 'D3' },
    fresh()
  )
  for (const scope of ['all', 'A', 'B', 'C'] as const) {
    for (const mode of ['focus', 'detail'] as const) {
      const graph = buildGraph(file, scope, mode)
      const view = geometry(graph)
      if (scope === 'all' && mode === 'focus') {
        assert.equal(view.bands.length, 3)
        assert.equal(new Set(view.placed.map((n) => n.y)).size, 3)
        assert(view.paths.filter((e) => e.caption).length >= 8)
      }
      for (const n of graph.nodes) {
        const edges = graph.edges.filter((e) => e.to === n.id || e.from === n.id)
        const ids = new Set([n.id, ...edges.flatMap((e) => [e.from, e.to])])
        geometry({ nodes: graph.nodes.filter((v) => ids.has(v.id)), edges })
      }
    }
  }
})
test('图谱 · 密集的栈帧、同列和跳列关系不会穿过实体框', () => {
  const { nodes, edges }: EvidenceGraph = { nodes: [], edges: [] }
  for (let i = 0; i < 48; i++) {
    nodes.push({
      id: 'n' + i,
      title: '上下文 ' + i,
      subtitle: '合成',
      refs: ['E001'],
      column: i % 5,
      detail: '布局测试',
      level: 'fact',
      kind: 'thread',
      target: i < 22 ? 'A' : i < 32 ? 'B' : i < 42 ? 'C' : 'all'
    })
    if (i > 0) {
      for (const source of new Set([i - 1, i % 4, Math.max(0, i - 5), 0]))
        if (source !== i)
          edges.push({
            id: source + '-' + i,
            from: 'n' + source,
            to: 'n' + i,
            label: '核对现场',
            refs: ['E001'],
            level: 'fact',
            detail: '布局测试'
          })
    }
  }
  geometry({ nodes, edges })
  geometry({ nodes: [], edges: [] })
})
