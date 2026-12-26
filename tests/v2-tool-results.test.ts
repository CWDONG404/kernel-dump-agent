import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { actionKey, Collector } from '../src/main/v2/collector'
import { Journal, summary } from '../src/main/v2/journal'
import { ModelGateway } from '../src/main/v2/models'
import { createExercise } from '../src/main/v2/replay'
import { Vault } from '../src/main/v2/vault'
import { Workspace, type Host } from '../src/main/v2/workspace'
import type { Action, CaseFile, IndexRow } from '../src/shared/v2/case'

// 仅使用内存案件和合成回放。载入已完成的案件，避免通过 GUI 或外部进程模拟调试器异常。
async function openCase(t: TestContext, prepare?: (file: CaseFile, journal: Journal) => void) {
  const host: Host = {
    choose: async () => [], output: async () => false, locate() {}, license: async () => {}, enhance: async () => undefined
  }
  const vault = new Vault<CaseFile, IndexRow>(':memory:')
  const file = createExercise('partial')
  vault.create(file, summary(file))
  const journal = new Journal(file, vault)
  await new Collector(journal).initial(file.samples, new AbortController().signal)
  prepare?.(file, journal)
  journal.save()
  const workspace = new Workspace('', vault, new ModelGateway({ directory: '' }), host, () => {})
  t.after(() => workspace.close())
  assert.equal((await workspace.request({ op: 'open', id: file.id })).ok, true)
  const doc = workspace.snapshot().file!
  const query = (action: Action) => workspace.request({ op: 'tool', action })
  return { workspace, doc, query }
}

test('手工工具区分完整、部分和未取得数据，返回的编号能核对原始记录', async t => {
  const { workspace, doc, query } = await openCase(t)
  for (const [action, coverage, ok] of [
    [{ sample: 'A', op: 'threads' }, 'partial', true],
    [{ sample: 'B', op: 'threads' }, 'complete', true],
    [{ sample: 'A', op: 'wait' }, 'absent', false]
  ] as const) {
    const result = await query(action)
    const item = doc.evidence.at(-1)!
    assert.equal(item.coverage, coverage)
    assert.deepEqual(result, { ok, coverage, ref: item.id, detail: item.detail })
    assert.ok(workspace.raw(doc.id, result.ref!))
  }
})

test('实际查询被拒后回传失败编号，不把失败登记为已完成动作，重试会生成新记录', async t => {
  const { workspace, doc, query } = await openCase(t)
  const action: Action = { sample: 'A', op: 'lookup', moduleId: 'm0', kind: 'type', name: '_IRP' }
  const sample = doc.samples[0]!
  const first = await query(action)
  const row = doc.evidence.at(-1)!
  assert.equal(row.coverage, 'failed')
  assert.deepEqual(first, { ok: false, coverage: 'failed', ref: row.id, detail: row.detail })
  assert.equal(JSON.parse(workspace.raw(doc.id, first.ref!)).response.ok, false)
  assert.equal(sample.actions[actionKey(action)], undefined)
  const again = await new Collector(new Journal(doc)).run(action, '重新核实', new AbortController().signal)
  assert.equal(again.source, 'replay')
  assert.notEqual(again.refs[0], first.ref)
  assert.equal(doc.evidence.at(-1)?.replaces, undefined)
})

test('历史案件缺少引擎时复查失败，旧栈和有效缓存仍在，失败原文可查', async t => {
  const { workspace, doc, query } = await openCase(t, file => { delete file.replay })
  const sample = doc.samples[0]!
  const old = structuredClone(sample.stacks)
  const action: Action = { sample: 'A', op: 'stack' }
  const result = await query(action)
  const row = doc.evidence.at(-1)!
  assert.equal(row.replaces, undefined)
  assert.equal(row.coverage, 'failed')
  assert.deepEqual(result, { ok: false, coverage: 'failed', ref: row.id, detail: row.detail })
  assert.match(workspace.raw(doc.id, row.id), /引擎/)
  assert.equal(sample.actions[actionKey(action)], old[0]!.ref)
  assert.deepEqual(sample.stacks, old)
})

test('停止进行中的工具调用返回中断编号，不产生成功提示或替代关系', async t => {
  const { workspace, doc, query } = await openCase(t)
  const action: Action = { sample: 'A', op: 'stack' }
  const sample = doc.samples[0]!
  const old = sample.stacks[0]!.ref
  const pending = query(action)
  await workspace.request({ op: 'cancel' })
  const result = await pending
  const row = doc.evidence.at(-1)!
  assert.equal(row.coverage, 'cancelled')
  assert.equal(row.replaces, undefined)
  assert.equal(result.ok, false)
  assert.equal(result.coverage, 'cancelled')
  assert.equal(result.ref, row.id)
  assert.ok(workspace.raw(doc.id, row.id))
  assert.equal(sample.actions[actionKey(action)], old)
  assert.equal(sample.stacks[0]?.ref, old)
})

test('目标不合规的请求无新证据，不借用上一次成功查询编号', async t => {
  const { doc, query } = await openCase(t)
  const count = doc.evidence.length
  const result = await query({ sample: 'A', op: 'stack', threadId: 't1234' })
  assert.equal(result.ok, false)
  assert.equal(result.ref, undefined)
  assert.equal(result.coverage, undefined)
  assert.equal(doc.evidence.length, count)
})

test('重新打开旧案只释放失效动作占位，失败原文与已取得的动作完整保留', async t => {
  const failed = actionKey({ sample: 'A', op: 'module', moduleId: 'm1' })
  const cancelled = actionKey({ sample: 'A', op: 'threads' })
  const { doc, workspace } = await openCase(t, (file, journal) => {
    for (const [op, key, coverage] of [['module', failed, 'failed'], ['threads', cancelled, 'cancelled']] as const) {
      const row = journal.add('A', { op, coverage, source: 'replay', title: '旧案复查', detail: '合成中断' }, { coverage })
      file.samples[0]!.actions[key] = row.id
    }
  })
  const sample = doc.samples[0]!
  assert.equal(sample.actions[failed], undefined)
  assert.equal(sample.actions[cancelled], undefined)
  assert.equal(sample.actions[actionKey({ sample: 'A', op: 'stack' })], sample.stacks[0]!.ref)
  assert.equal(sample.actions[actionKey({ sample: 'A', op: 'wait' })], sample.waits!.ref)
  for (const row of doc.evidence.slice(-2)) assert.equal(JSON.parse(workspace.raw(doc.id, row.id)).coverage, row.coverage)
})
