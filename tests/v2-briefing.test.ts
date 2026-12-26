import assert from 'node:assert/strict'
import test from 'node:test'
import { practice } from '../scripts/v2-harness'
import { summary } from '../src/main/v2/journal'
import { revise } from '../src/main/v2/judgment'
import { bugSummary } from '../src/main/v2/reports'
import { project } from '../src/main/v2/reports/projection'
import { current, type PairKind } from '../src/shared/v2/case'
import { firstPair } from '../src/shared/v2/pair-order'

async function reviewed() {
  const { file, collector } = await practice()
  const { signal } = new AbortController()
  for (const sample of ['B', 'C'] as const) {
    await collector.run({ sample, op: 'wait' }, '合成补查', signal)
  }
  revise(file, '合成复核')
  return file
}

test('历史使用最新一版的优先样本对，不向索引复制发现、命令、原文或路径', async () => {
  const file = await reviewed()
  const latest = current(file)!
  const marker = 'PRIVATE-MATERIAL'
  for (const f of latest.findings) f.headline = marker
  for (const pair of latest.pairs) {
    pair.reason = pair.next = marker
    pair.conflicts = pair.missing = pair.common = [marker]
  }
  file.samples[0]!.file.path = marker
  const before = structuredClone(file)
  const row = summary(file)
  assert.equal(row.summary, 'v2 · 3 份 · B / C · 发现反例，建议分开复现')
  assert.equal(row.version, 2)
  assert.doesNotMatch(JSON.stringify(row), /PRIVATE-MATERIAL|E00\d|0xffff|AsterFlt/)
  assert.deepEqual(file, before)
  file.judgments.pop()
  assert.match(summary(file).summary, /^v1 · 3 份 · B \/ C · 异常特征相似/)
  assert.doesNotMatch(summary(file).summary, /反例/)
  current(file)!.pairs = []
  assert.match(summary(file).summary, /尚未形成联合判断/)
  file.judgments.length = 0
  assert.match(summary(file).summary, /尚未完成初查/)
})

test('历史与现场的样本对排序同级稳定，忽略不属于本案的样本，单份仍显示本案判断', async () => {
  const { file } = await practice()
  const latest = current(file)!
  const [ab, ac, bc] = latest.pairs
  const order: PairKind[] = ['separate', 'joint', 'duplicate', 'similar', 'unknown']
  for (const [i, kind] of order.entries()) {
    latest.pairs = [
      { ...ab!, kind: order[i + 1] ?? kind },
      { ...ac!, kind },
      { ...bc!, kind }
    ]
    const before = structuredClone(latest.pairs)
    const first = firstPair(latest.pairs)!
    assert.equal(first.kind, kind)
    assert.equal(first.right, i < 4 ? 'C' : 'B')
    assert(summary(file).summary.includes(first.left + ' / ' + first.right))
    assert.deepEqual(latest.pairs, before)
  }
  latest.pairs = [
    { ...bc!, kind: 'separate' },
    { ...ab!, kind: 'similar' }
  ]
  file.samples.pop()
  assert.match(summary(file).summary, /2 份 · A \/ B · /)
  file.samples.pop()
  assert.equal(summary(file).summary, latest.findings[0]!.headline)
})

test('缺陷摘要先呈现分查的交接差异、直接引用和复核方向，再分段列出各样本与其他比较', async () => {
  const file = await reviewed()
  const before = structuredClone(file)
  const view = project(file)
  const lead = view.pairs[0]!
  const output = bugSummary(file)
  const sections = output.split('\n\n')
  assert.match(sections[0]!, /^【合成回放】.*\n内核崩溃调查 v2 · 发现反例/)
  const [, b, c] = file.samples
  const refs = [b!.waits!.ref, c!.waits!.ref, b!.power!.ref, c!.power!.ref]
  assert.match(sections[1]!, /^B \/ C · .*B 在发送前排队，C 已交给下层。/)
  assert(sections[1]!.includes(' [' + refs.join(' ') + ']\n'))
  assert.match(sections[1]!, /分开复现，继续检查共同上游。/)
  assert.deepEqual(
    sections.slice(2, 5).map((s) => s.slice(0, 4)),
    ['样本 A', '样本 B', '样本 C']
  )
  for (const p of view.pairs) assert.equal(output.split(p.name + ' · ').length, 2)
  for (const ref of lead.refs.ids) assert.equal(sections[1]!.split(ref).length, 2)
  assert(output.indexOf('A / B · ') > output.indexOf('样本 C'))
  assert.match(output, /尚无复测记录。[\s\S]*不足以单独确认根因。$/)
  assert.deepEqual(file, before)
})

test('摘要保留直接与补充两组缺引提示，按报告投影顺序处理没有专属观测的样本对', async () => {
  const file = await reviewed()
  const latest = current(file)!
  const selected = firstPair(latest.pairs)!
  const bad = file.samples[1]!.waits!.ref
  file.evidence = file.evidence.filter((row) => row.id !== bad)
  selected.refs.push('PRIVATE-REF')
  const lead = bugSummary(file).split('\n\n')[1]!
  assert.equal(lead.split('[引用缺失]').length, 3)
  assert(!lead.includes(bad))
  assert(!lead.includes('PRIVATE-REF'))
  latest.pairs = [{ ...selected, kind: 'duplicate' }]
  const duplicate = bugSummary(file)
  assert.match(duplicate.split('\n\n')[1]!, /^B \/ C · 文件完全重复。文件长度与完整摘要相同。/)
  assert.equal(duplicate.split('B / C · ').length, 2)
  latest.pairs.length = 0
  assert.match(bugSummary(file).split('\n\n')[1]!, /^样本 A · /)
})
