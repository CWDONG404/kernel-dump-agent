import assert from 'node:assert/strict'
import test from 'node:test'
import { fresh, practice } from '../scripts/v2-harness'
import { actionKey } from '../src/main/v2/collector'
import { revise } from '../src/main/v2/judgment'
import { ModelGateway } from '../src/main/v2/models'
import { preparePlan } from '../src/main/v2/planning'
import { hypotheses, options } from '../src/main/v2/reasoning'
import { buildReport } from '../src/main/v2/reports'
import { Vault } from '../src/main/v2/vault'
import { Workspace, type Host } from '../src/main/v2/workspace'
import { current, type CaseFile, type IndexRow, type Turn } from '../src/shared/v2/case'
import { buildGraph } from '../src/shared/v2/graph'
import { bindHandoff, compareHandoff, handoff } from '../src/shared/v2/handoff'

const phase = 'PRIVATE_PHASE_106'
const host: Host = { choose: async () => [], output: async () => true, locate() {}, license: async () => {}, enhance: async () => undefined }
const turn: Turn = {
  id: 'example', at: '', scope: 'all', goal: '对比共同机制', strategy: 'D3', method: 'model', calls: 0, actions: 0,
  answer: '', refs: [], steps: [], hypotheses: [], startVersion: 1, endVersion: 1, stop: '', elapsedMs: 0
}
function packet(file: CaseFile, names = false) {
  const plan = preparePlan(file, turn, { question: false, versions: false, names }, true, 8)
  const text = plan.request.user
  assert.doesNotMatch(text, /PRIVATE_|0xffff|D0 → D3/)
  if (!names) assert.doesNotMatch(text, /AsterFlt|OrbitBus|ntoskrnl/i)
  const payload = JSON.parse(text)
  return { plan, b: payload.samples[1], c: payload.samples[2], match: payload.pairs[2].handoff }
}
const pair = (f: CaseFile) => current(f)!.pairs[2]!
const hypothesis = (f: CaseFile) => hypotheses(f, 'all').find(h => h.id === 'PBC')!

test('人工入口拒绝同名多实例和一驱动多层，保留仅记录原文的途径', async t => {
  const w = new Workspace('', new Vault<CaseFile, IndexRow>(':memory:'), new ModelGateway({ directory: '' }), host, () => {})
  t.after(() => w.close())
  assert((await w.request({ op: 'demo', branch: 'similar' })).ok)
  const file = w.snapshot().file!, b = file.samples[1]!, c = file.samples[2]!
  const manual = (sample: 'B' | 'C', state: string, moduleId = 'm1', stage = phase) => w.request({
    op: 'manual', entry: { sample, state, phase: stage, title: 'PRIVATE_TITLE', moduleId, text: 'PRIVATE_RAW' }
  })
  const p = b.power!.value, start = file.evidence.length
  p.layers = [...p.layers, { ...p.layers[0]!, index: 4, current: false }]
  p.stackCount = 4
  const many = await manual('B', 'queued')
  assert.equal(many.ok, false)
  assert.match(many.detail!, /多个请求栈层/)
  p.layers.pop()
  p.stackCount = 3
  b.modules.push({ ...b.modules[1]!, id: 'm8', index: 8, name: 'ASTERFLT.sys' })
  const sameName = await manual('B', 'queued')
  assert.equal(sameName.ok, false)
  assert.match(sameName.detail!, /同名模块/)
  assert.equal(file.evidence.length, start)
  assert((await w.request({ op: 'manual', entry: { sample: 'B', title: 'PRIVATE_TITLE', text: 'PRIVATE_RAW' } })).ok)
  assert.equal(b.waits, undefined)
  b.modules.pop()
  const saved = await manual('B', 'queued')
  assert(saved.ok)
  assert.equal(JSON.parse(w.raw(file.id, saved.ref!)).binding.device, p.layers[0]!.device)
  assert((await manual('C', 'forwarded', 'm2')).ok)
  assert.equal(pair(file).kind, 'similar')
  assert.match(pair(file).reason, /未对齐/)
  assert.equal(hypothesis(file).verdict, 'blocked')
  assert.deepEqual(hypothesis(file).against, [])
  assert.deepEqual(hypothesis(file).support, [])
  const different = packet(file)
  assert.equal(different.match.owner, 'different')
  assert.equal(different.match.phase, 'same')
  assert.equal(different.match.comparable, false)
  assert.notEqual(different.b.queue.owner, different.c.queue.owner)
  assert.equal(different.b.queue.source, 'manual')
  assert.equal(different.b.queue.binding, 'linked')
  assert.equal(different.plan.visibleNames?.size, 0)
  assert(packet(file, true).plan.visibleNames?.has('AsterFlt.sys'))
  assert((await manual('C', 'forwarded', 'm1', 'PRIVATE_PHASE_240')).ok)
  assert.equal(packet(file).match.phase, 'different')
  assert.equal(hypothesis(file).verdict, 'blocked')
  assert.equal(pair(file).kind, 'similar')
  assert.match(buildReport(file, {}), /操作阶段未对齐/)
  assert((await manual('C', 'forwarded')).ok)
  assert.equal(pair(file).kind, 'separate')
  assert.equal(packet(file).match.comparable, true)
  assert.match(pair(file).reason, /人工标注/)
  const h = hypothesis(file)
  assert.equal(h.verdict, 'challenged')
  assert.deepEqual(h.support, [b.waits!.ref])
  assert.deepEqual(h.against, [c.waits!.ref])
  assert.match(h.title, /人工标注/)
  file.turns.push({ ...turn, endVersion: current(file)!.version, hypotheses: [h] })
  const graph = buildGraph(file, 'all', 'detail')
  const claim = graph.nodes.find(n => n.kind === 'hypothesis')!
  assert.match(claim.subtitle, /人工待复核/)
  assert(graph.edges.some(e => e.to === claim.id && e.label === '反证' && e.refs.includes(c.waits!.ref)))
  const html = buildReport(file, {})
  assert.match(html, /人工交接标注待复核/)
  assert.doesNotMatch(html, /PRIVATE_|0xffff|AsterFlt/i)
  assert((await manual('C', 'queued')).ok)
  assert.equal(pair(file).kind, 'joint')
  assert.match(pair(file).reason, /仍需确认/)
  const latest = c.waits!.ref
  assert.equal((await manual('C', 'unknown')).ok, false, '旧入口没有案件和原记录编号，不能撤回方向')
  assert.equal(c.waits!.ref, latest)
  assert((await w.request({ op: 'withdrawHandoff', caseId: file.id, sample: 'C', ref: latest })).ok)
  assert.equal(pair(file).kind, 'unknown')
  assert.equal(hypothesis(file).verdict, 'blocked')
  assert.equal(packet(file).match.comparable, false)
  assert.equal(packet(file).c.queue.state, 'unknown')
  assert.equal(packet(file).c.queue.owner, undefined)
  assert.equal(packet(file).c.queue.slot, undefined)
})

test('附加链重叠不能代替请求槽归属，操作不同也不能互作反证', async () => {
  const { file, collector } = await practice()
  const b = file.samples[1]!, c = file.samples[2]!
  c.power!.value.layers[0]!.minor = 3
  for (const sample of ['B', 'C'] as const) await collector.run({ sample, op: 'wait' }, '核对交接', fresh())
  revise(file, '操作不同')
  assert.equal(compareHandoff(b, c).operation, 'different')
  assert.equal(hypothesis(file).verdict, 'blocked')
  assert.equal(packet(file).match.comparable, false)
  assert(!['joint', 'separate'].includes(pair(file).kind))
  for (const s of [b, c]) {
    delete s.waits
    s.power!.value.layers = [{ index: 1, current: true, reason: '缺页' }]
  }
  revise(file, '仅附加链重叠')
  assert.equal(pair(file).kind, 'unknown')
  assert.match(pair(file).missing.join(), /附加设备/)
})

for (const issue of ['slot', 'device', 'irp', 'legacy', 'identity'] as const) {
  test('无法重建交接绑定时不复用旧方向 · ' + issue, async () => {
    const { file, collector } = await practice()
    for (const sample of ['B', 'C'] as const) await collector.run({ sample, op: 'wait' }, '核对交接', fresh())
    const c = file.samples[2]!, p = c.power!.value, w = c.waits!
    const before = structuredClone(w)
    if (issue === 'slot') p.layers[0]!.index = 2
    if (issue === 'device') p.layers[0]!.device = '0xDEADBEEF'
    if (issue === 'irp') p.irp = c.open!.value.args[3] = '0x1234'
    if (issue === 'legacy') delete w.value.binding
    if (issue === 'identity') p.layers[0]!.driverStart = '0x123'
    revise(file, '原始现场无法复核')
    assert.equal(handoff(c).status, 'unbound')
    assert.equal(hypothesis(file).verdict, 'blocked')
    assert.equal(pair(file).kind, 'unknown')
    const prepared = packet(file)
    assert.equal(prepared.c.queue.state, 'unknown')
    assert.equal(prepared.c.queue.owner, undefined)
    const graph = buildGraph(file, 'C', 'detail')
    const queue = graph.nodes.find(n => n.kind === 'queue')!
    assert.equal(queue.level, 'missing')
    assert(!graph.edges.some(e => e.from === queue.id && e.label === '记录提及'))
    assert.doesNotMatch(buildReport(file, {}), /显示请求已交给下层/)
    assert.equal(c.waits!.value.state, before.value.state)
    if (issue === 'identity') assert.throws(() => bindHandoff(c, 'm1'), /模块基址/)
  })
}

test('线程候选先去除失败记录，再取十二条，后续可查对象不被前页遮挡', async () => {
  const { file } = await practice()
  const s = file.samples[1]!
  s.threads = { ref: 'E001', value: {
    scope: 'process_list', total: 13, offset: 0, nextOffset: null,
    threads: Array.from({ length: 13 }, (_, i) => ({ id: 't' + i, address: '0x' + (0x100 + i).toString(16), state: 5, current: false }))
  } }
  const select = () => options(file, 'B', '查看线程').filter(item => item.action.op === 'stack')
  const list = select()
  assert.equal(list.length, 12)
  for (const item of list) s.actions[actionKey(item.action)] = 'E999'
  assert.deepEqual(select().map(item => item.action.threadId), ['t12'])
})
