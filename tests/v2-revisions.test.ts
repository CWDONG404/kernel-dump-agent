import { strict as assert } from 'node:assert'
import test from 'node:test'
import { practice, fresh } from '../scripts/v2-harness'
import { revise } from '../src/main/v2/judgment'
import { compareRevisions } from '../src/shared/v2/revisions'

test('同案两版比较保留反例出现前的判断，逐项核对新引用和复测记录', async () => {
  const { file, collector, journal } = await practice()
  const initial = file.judgments[0]!
  const frozen = structuredClone(initial)
  assert.equal(initial.evidenceCount, file.evidence.length)
  await collector.run({ op: 'wait', sample: 'B' }, '核对交接', fresh())
  const step = revise(file, '补查 B')
  await collector.run({ op: 'wait', sample: 'C' }, '核对反例', fresh())
  const end = revise(file, '补查 C')
  const pair = compareRevisions(file, initial, end)
  assert.equal(pair.changed, 1)
  const row = pair.items[0]!
  assert.equal(row.key, 'BC')
  assert.equal(row.from?.pair, 'similar')
  assert.equal(row.to?.pair, 'separate')
  assert.equal(row.kind, 'outcome')
  assert.deepEqual(
    pair.entries?.map((e) => e.row.target),
    ['B', 'C']
  )
  assert(pair.entries?.every((e) => e.cited && row.added.includes(e.row.id)))
  assert.equal(compareRevisions(file, step, end).entries?.length, 1)
  assert.ok(row.changes.some((c) => c.key === '冲突' && !c.before && c.after))
  const note = journal.add(
    'all',
    { op: 'trial', title: '复测', detail: '到达目标', source: 'manual', coverage: 'complete' },
    {}
  )
  const trial = revise(file, '登记复测', ['样本 A · 到达目标未复现'])
  const same = compareRevisions(file, end, trial)
  assert.equal(same.stable, same.items.length)
  assert.deepEqual(same.added, [])
  assert.deepEqual(same.entries, [{ row: note, cited: false }])
  assert.deepEqual(initial, frozen)
  assert.equal(compareRevisions(file, initial, end).entries?.length, 2)
})
test('引用换代与结论分开。旧存档无精确边界，不按时间戳推断新增记录', async () => {
  const { file } = await practice()
  const first = file.judgments[0]!
  const second = structuredClone(first)
  second.version = 2
  file.judgments.push(second)
  const p = second.pairs[0]!
  const ref = p.refs.shift()!
  let diff = compareRevisions(file, first, second)
  assert.equal(diff.items[0]!.kind, 'citation')
  assert.deepEqual(diff.items[0]!.dropped, [ref])
  assert.deepEqual(diff.entries, [])
  delete first.evidenceCount
  diff = compareRevisions(file, first, second)
  assert.equal(diff.entries, undefined)
  assert.equal(diff.symbols, undefined)
  assert.equal(diff.changed, 0)
  assert.throws(() => compareRevisions(file, second, first), /两个版本/)
  assert.throws(() => compareRevisions(file, structuredClone(first), second), /两个版本/)
  first.evidenceCount = 0
  file.evidence[1]!.id = 'E075'
  assert.equal(compareRevisions(file, first, second).entries, undefined)
})
test('只核对该区间已采用的 DbgEng 符号重载，未采用尝试与过往记录不得计入', async () => {
  const { file, journal } = await practice()
  const first = file.judgments[0]!
  const s = file.samples[0]!
  const before = s.modules[0]!
  for (const op of ['reload', 'symbol-attempt-reload', 'verify']) {
    const e = journal.add('A', { op, source: 'dbgeng', title: op, detail: '', coverage: 'complete' }, {})
    s.symbols.push({
      at: e.at,
      moduleId: before.id,
      ref: e.id,
      before,
      after: { ...before, symbolState: 'matched' },
      status: '',
      detail: ''
    })
  }
  const second = revise(file, '更改符号', ['重载'])
  const diff = compareRevisions(file, first, second)
  assert.equal(diff.symbols?.length, 1)
  assert.equal(diff.symbols?.[0]?.ref, diff.entries?.[0]?.row.id)
  assert.equal(diff.entries?.length, 3)
  assert.deepEqual(compareRevisions(file, second, revise(file, '其他', ['其他'])).symbols, [])
})
