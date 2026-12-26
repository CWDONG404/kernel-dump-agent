// 功能冻结时未实现的接收方反查草案。用 node --import tsx --test tests/*.proposal.ts 独立复核，结果见交付记录。
import assert from 'node:assert/strict'
import test from 'node:test'
import { Collector } from '../src/main/v2/collector'
import { Journal } from '../src/main/v2/journal'
import { revise } from '../src/main/v2/judgment'
import { createExercise } from '../src/main/v2/replay'
import { buildReport } from '../src/main/v2/reports'
import { project } from '../src/main/v2/reports/projection'

async function exercise(size = 3) {
  const file = createExercise('counterexample')
  file.id = '12345678-abcd-4aaa-a123-123456789999'
  file.title = 'NEVER-PUBLISH'
  file.samples.length = size
  const journal = new Journal(file)
  const collector = new Collector(journal)
  const { signal } = new AbortController()
  await collector.initial(file.samples, signal)
  if (size === 3) {
    for (const sample of ['C', 'B'] as const) await collector.run({ sample, op: 'wait' }, 'NEVER-PUBLISH', signal)
    revise(file, 'NEVER-PUBLISH')
  }
  return { file, journal }
}

const refs = (html: string) => [...html.matchAll(/href="#(E\d+)"/g)].map((match) => match[1]!)
const callout = (html: string) => /<div class="callout">([\s\S]*?)<\/div>/.exec(html)![1]!
function row(html: string, id: string) {
  const start = html.indexOf('<tr id="' + id + '"')
  assert(start >= 0, id)
  return html.slice(start, html.indexOf('</tr>', start))
}

test('证据索引能直接取回本机查询串并返回引用该记录的样本和对照，屏幕就地展示，打印不展开', async () => {
  const { file } = await exercise()
  const html = buildReport(file)
  const b = file.samples[1]!
  const line = row(html, b.waits!.ref)
  assert(line.includes('KDA-12345678ABCD ' + b.waits!.ref))
  assert.match(line, /href="#sample-2">样本 B<\/a>/)
  assert.match(line, /href="#pair-1">B \/ C<\/a>/)
  assert.doesNotMatch(line, /href="#sample-[13]"|>A \/ C<\/a>/)
  assert.match(line, /<td data-label="编号"><div>E\d+<\/div><\/td>/)
  assert.doesNotMatch(html, /NEVER-PUBLISH|<script|<iframe|https?:\/\//)
  const anchors = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]!)
  assert.equal(anchors.length, new Set(anchors).size)
  for (const [, href] of html.matchAll(/\shref="([^"]+)"/g)) {
    assert.match(href!, /^#[a-zA-Z0-9-]+$/)
    assert(anchors.includes(href!.slice(1)))
  }
  assert.match(html, /\.record-links\s*\{\s*display:\s*none/)
  assert.match(html, /@media screen\s*\{[^}]*tr:target \.record-links\s*\{\s*display:\s*grid/)
})

test('失效交接号、重复证据与缺失证据不生成可用的检索文本或失效链接', async () => {
  const { file } = await exercise()
  const b = file.samples[1]!
  const repeated = b.waits!.ref
  file.evidence.push({ ...file.evidence.find((e) => e.id === repeated)! })
  const missing = b.power!.ref
  file.evidence = file.evidence.filter((e) => e.id !== missing)
  const html = buildReport(file)
  for (const id of [repeated, missing]) {
    assert(!html.includes('href="#' + id + '"'))
    assert(!html.includes('KDA-12345678ABCD ' + id))
  }
  assert.match(callout(html), /无法定位/)
  file.id = 'NEVER-PUBLISH'
  const withoutKey = buildReport(file)
  assert.doesNotMatch(withoutKey, /KDA-|NEVER-PUBLISH/)
  assert.match(row(withoutKey, b.open!.ref), /href="#sample-2"/)
})
