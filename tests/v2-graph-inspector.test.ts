import assert from 'node:assert/strict'
import test from 'node:test'
import { practice } from '../scripts/v2-harness'
import { revise } from '../src/main/v2/judgment'
import { buildGraph } from '../src/shared/v2/graph'
import { inspectorRefs } from '../src/renderer/v2/graph-inspector'

async function investigation(branch: 'counterexample' | 'similar' = 'counterexample') {
  const { file, collector } = await practice(branch)
  for (const sample of ['C', 'B'] as const)
    await collector.run({ sample, op: 'wait' }, '本机演示', new AbortController().signal)
  const latest = revise(file, '补查')
  const pair = latest.pairs.find((p) => p.left === 'B' && p.right === 'C')!
  return { file, pair }
}

for (const branch of ['counterexample', 'similar'] as const)
  test('交接对照优先呈现当前两侧的交接与 IRP 原证 · ' + branch, async () => {
    const { file, pair } = await investigation(branch)
    for (const mode of ['focus', 'detail'] as const) {
      const graph = buildGraph(file, 'all', mode)
      const refs = graph.nodes.find((n) => n.id === 'graph-all-pair-B-C')!.refs
      const before = structuredClone({ file, graph })
      const [, b, c] = file.samples
      const first = [b!.waits!.ref, c!.waits!.ref, b!.power!.ref, c!.power!.ref]
      const result = inspectorRefs(file, graph, pair, refs)
      assert.equal(result.handoff, true)
      assert.deepEqual(result.ids, [...first, ...refs.filter((r) => !first.includes(r))])
      assert.deepEqual({ file, graph }, before)
      assert.equal(new Set(result.ids).size, refs.length)
    }
  })

test('撤销、错代、只覆盖一侧、历史视图或不能对齐的交接不提升引用且不从别处补证', async () => {
  const { file, pair } = await investigation()
  const graph = buildGraph(file, 'all', 'focus')
  const refs = graph.nodes.find((n) => n.id === 'graph-all-pair-B-C')!.refs
  const b = file.samples[1]!
  const order = () => inspectorRefs(file, buildGraph(file, 'all', 'focus'), pair, refs).ids
  const incomplete = refs.filter((r) => r !== b.waits!.ref)
  assert.deepEqual(inspectorRefs(file, graph, pair, incomplete), { ids: incomplete, handoff: false })
  assert.deepEqual(inspectorRefs(file, graph, { ...pair, kind: 'duplicate' }, refs), {
    ids: refs,
    handoff: false
  })
  b.symbolSnapshot = { ref: 'E999', reason: '保留上代' }
  assert.deepEqual(order(), refs)
  delete b.symbolSnapshot
  const saved = structuredClone(b.waits!)
  b.waits!.value.state = 'unknown'
  assert.deepEqual(order(), refs)
  b.waits = structuredClone(saved)
  b.waits!.value.phase = '不同阶段'
  assert.deepEqual(order(), refs)
  b.waits = structuredClone(saved)
  b.epoch++
  assert.deepEqual(order(), refs)
})
