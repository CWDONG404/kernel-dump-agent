import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { Collector } from '../src/main/v2/collector'
import { Journal } from '../src/main/v2/journal'
import { revise } from '../src/main/v2/judgment'
import { ModelGateway } from '../src/main/v2/models'
import { hypotheses } from '../src/main/v2/reasoning'
import { Vault } from '../src/main/v2/vault'
import { Workspace, type Host } from '../src/main/v2/workspace'
import { current, type CaseFile, type IndexRow } from '../src/shared/v2/case'
import { buildGraph } from '../src/shared/v2/graph'
import { handoff } from '../src/shared/v2/handoff'

const blocked = (): never => assert.fail('撤回人工记录不应打开文件、调用外部程序或发送数据')
const host: Host = { choose: blocked, output: blocked, locate: blocked, license: blocked, enhance: blocked }

async function setup(t: TestContext) {
  const vault = new Vault<CaseFile, IndexRow>(':memory:')
  const w = new Workspace('', vault, new ModelGateway({ directory: '' }), host, () => {})
  t.after(() => w.close())
  assert.ok((await w.request({ op: 'demo', branch: 'counterexample' })).ok)
  const file = w.snapshot().file!
  const save = async (sample: 'B' | 'C', state: 'queued' | 'forwarded') => {
    const saved = await w.request({ op: 'manual', entry: {
      sample, state, moduleId: 'm1', phase: 'PRIVATE_PHASE', title: 'PRIVATE_TITLE', text: 'PRIVATE_RAW'
    } })
    assert.ok(saved.ok && saved.ref, saved.detail)
    return saved.ref
  }
  const withdraw = (sample: 'A' | 'B' | 'C', ref: string, caseId = file.id) =>
    w.request({ op: 'withdrawHandoff', caseId, sample, ref })
  return { w, vault, file, save, withdraw, b: file.samples[1]!, c: file.samples[2]! }
}

test('读取权撤回且 IRP 消失时仍可撤回人工方向，恢复原槽并重开案件不会复活旧判断', async t => {
  const { w, vault, file, c, save, withdraw } = await setup(t)
  await save('B', 'queued')
  const ref = await save('C', 'forwarded')
  const initial = current(file)!
  assert.equal(initial.pairs[2]!.kind, 'separate')
  const old = structuredClone(c.waits!)
  const power = c.power!
  const original = w.raw(file.id, ref)
  const oldEpoch = c.epoch
  c.epoch++
  c.symbolSnapshot = { ref: power.ref, reason: '合成撤权快照' }
  assert.equal((await w.request({ op: 'manual', entry: {
    sample: 'C', state: 'queued', moduleId: 'm1', phase: '手动', title: '记录', text: '不能用旧视图更新方向'
  } })).ok, false)
  delete c.power
  assert.equal(handoff(c).status, 'unbound')
  revise(file, '模拟符号变化')
  const before = current(file)!
  const count = file.evidence.length
  const result = await withdraw('C', ref)
  assert.ok(result.ok && result.ref, result.detail)
  assert.equal(file.evidence.length, count + 1)
  assert.equal(current(file)!.version, before.version + 1)
  assert.equal(initial.pairs[2]!.kind, 'separate')
  const entry = file.evidence.at(-1)!
  assert.equal(entry.id, result.ref)
  assert.equal(entry.source, 'manual')
  assert.equal(entry.target, 'C')
  assert.equal(entry.replaces, ref)
  assert.match(entry.title, /撤回/)
  assert.equal(c.symbolSnapshot.reason, '合成撤权快照')
  const audit = w.raw(file.id, result.ref)
  const payload = JSON.parse(audit)
  assert.equal(payload.withdrawn.ref, ref)
  assert.equal(payload.withdrawn.epoch, oldEpoch)
  assert.equal(payload.withdrawn.state, old.value.state)
  assert.equal(payload.withdrawn.phase, old.value.phase)
  assert.deepEqual(payload.withdrawn.binding, old.value.binding)
  assert.equal(payload.receivedAt.epoch, c.epoch)
  assert.doesNotMatch(audit, /PRIVATE_RAW|PRIVATE_TITLE/)
  assert.equal(w.raw(file.id, ref), original)
  assert.equal(c.waits?.ref, result.ref)
  assert.equal(c.waits?.value.state, 'unknown')
  assert.equal(c.waits?.value.binding, undefined)
  assert.equal(c.waits?.value.owner, undefined)
  assert.equal(c.waits?.value.phase, '')
  assert.equal(c.waits?.value.thread, undefined)
  delete c.symbolSnapshot
  c.epoch++
  c.actions = {}
  // 与 Collector.clear 一样从空清单重读。旧页和新页重叠会被拒绝，不能再沿用上代凭据。
  const previousModule = c.moduleRefs.m1
  c.modules = []
  c.moduleRefs = {}
  c.stacks = []
  delete c.moduleCount
  delete c.moduleCoverage
  delete c.open
  // 重新取得同一请求的新代记录，图谱不会采用上一代的打开记录或旧槽。
  const journal = new Journal(file, vault)
  await new Collector(journal).initial([c], new AbortController().signal)
  assert.equal(c.moduleCoverage, 'complete')
  assert.notEqual(c.moduleRefs.m1, previousModule)
  assert.equal(file.evidence.find(e => e.id === c.moduleRefs.m1)?.epoch, c.epoch)
  journal.save()
  assert.deepEqual(c.power, { ref: file.evidence.findLast(e => e.op === 'power' && e.target === 'C')!.id, value: power.value })
  assert.ok((await w.request({ op: 'home' })).ok)
  assert.ok((await w.request({ op: 'open', id: file.id })).ok)
  const resumed = w.snapshot().file!
  assert.equal(handoff(resumed.samples[2]!).status, 'unknown')
  const pair = current(resumed)!.pairs[2]!
  assert.equal(pair.kind, 'unknown')
  assert.ok(!pair.refs.includes(ref) && pair.refs.includes(result.ref))
  assert.equal(hypotheses(resumed, 'all').find(h => h.id === 'PBC')?.verdict, 'blocked')
  const graph = buildGraph(resumed, 'C', 'detail')
  assert.equal(graph.nodes.find(n => n.kind === 'queue')?.level, 'missing')
  assert.ok(!graph.edges.some(e => e.refs.includes(ref)))
  assert.equal(w.raw(file.id, ref), original)
  assert.equal(w.raw(file.id, result.ref), audit)
  const report = w.report(file.id, {})
  assert.match(report.html, /C 交接情况不明/)
  assert.doesNotMatch(report.html + report.summary, /PRIVATE_|0xffff|AsterFlt/i)
  assert.equal((await withdraw('C', result.ref)).ok, false)
  const replacement = await save('C', 'queued')
  assert.equal(resumed.samples[2]!.waits?.ref, replacement)
  assert.equal(current(resumed)!.pairs[2]!.kind, 'joint')
})

test('拒绝错误案件、样本、已被替代的编号、原文补证、重复撤回和旧无范围撤回', async t => {
  const { w, file, b, c, save, withdraw } = await setup(t)
  const previous = await save('C', 'queued')
  const ref = await save('C', 'forwarded')
  const other = await save('B', 'queued')
  const plain = await w.request({ op: 'manual', entry: { sample: 'C', text: '原始观察', title: '不含方向' } })
  const before = file.evidence.length
  const version = current(file)!.version
  for (const req of [
    { caseId: randomUUID(), sample: 'C', ref }, { caseId: file.id, sample: 'B', ref },
    { caseId: file.id, sample: 'C', ref: previous }, { caseId: file.id, sample: 'C', ref: other },
    { caseId: file.id, sample: 'C', ref: plain.ref }, { caseId: file.id, sample: 'C', ref, binding: {} },
    { caseId: file.id, sample: 'C', ref: 'E0' }, { sample: 'C', ref }
  ]) assert.equal((await w.request({ op: 'withdrawHandoff', ...req })).ok, false)
  assert.equal((await w.request({ op: 'manual', entry: {
    sample: 'C', state: 'unknown', moduleId: 'm1', phase: '手动', title: '记录', text: '不能走旧入口'
  } })).ok, false)
  assert.equal(file.evidence.length, before)
  assert.equal(current(file)!.version, version)
  assert.equal(c.waits?.ref, ref)
  assert.equal(b.waits?.ref, other)
  // 当前样本仍有可读请求，唯独槽位不再能唯一核对。
  c.power!.value.layers = []
  assert.ok((await withdraw('C', ref)).ok)
  assert.equal((await withdraw('C', ref)).ok, false)
  assert.equal(file.evidence.length, before + 1)
  assert.equal(b.waits?.ref, other)
})

test('合成队列事实禁止撤回，伪造为人工来源同样拒绝', async t => {
  const { w, file, b, withdraw } = await setup(t)
  const result = await w.request({ op: 'tool', action: { sample: 'B', op: 'wait' } })
  assert.ok(result.ok && b.waits)
  assert.equal(b.waits.value.origin, 'replay')
  const ref = b.waits.ref
  const before = file.evidence.length
  assert.equal((await withdraw('B', ref)).ok, false)
  assert.equal((await w.request({ op: 'manual', entry: {
    sample: 'B', state: 'forwarded', moduleId: 'm1', phase: '手动', text: '不替代合成实测', title: '记录'
  } })).ok, false)
  b.waits.value.origin = 'manual'
  assert.equal((await withdraw('B', ref)).ok, false)
  assert.equal(file.evidence.length, before)
  assert.equal(b.waits.ref, ref)
})

test('旧案件已有的 unknown 可按历史保留，旧方向缺少 binding 也能独立撤回', async t => {
  const { w, file, b, c, save, withdraw } = await setup(t)
  const unknown = await save('B', 'queued')
  const old = await save('C', 'forwarded')
  b.waits!.value.state = 'unknown'
  delete b.waits!.value.binding
  delete c.waits!.value.binding
  assert.ok((await w.request({ op: 'rename', title: '模拟未保存层标识的早期版本' })).ok)
  assert.ok((await w.request({ op: 'home' })).ok)
  assert.ok((await w.request({ op: 'open', id: file.id })).ok)
  assert.equal(handoff(w.snapshot().file!.samples[1]!).status, 'unknown')
  assert.equal((await withdraw('B', unknown)).ok, false)
  assert.equal(handoff(w.snapshot().file!.samples[2]!).status, 'unbound')
  const done = await withdraw('C', old)
  assert.ok(done.ok && done.ref)
  assert.equal(JSON.parse(w.raw(file.id, done.ref)).withdrawn.binding, null)
})
