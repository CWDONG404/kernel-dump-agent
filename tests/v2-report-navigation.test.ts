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

test('报告首屏和比较表按观察先后引用两侧交接及原请求，补充材料保持顺序且不重复', async () => {
  const { file } = await exercise()
  const before = structuredClone(file)
  const html = buildReport(file)
  const compare = html.split('<section id="compare">')[1]!.split('</section>')[0]!
  const first = compare.split('<tbody>')[1]!.split('</tr>')[0]!
  const [, b, c] = file.samples
  const direct = [b!.waits!.ref, c!.waits!.ref, b!.power!.ref, c!.power!.ref]
  const other = project(file).pairs[0]!.refs.ids.filter((id) => !direct.includes(id))
  assert.deepEqual(refs(callout(html)), direct)
  assert.deepEqual(refs(first), [...direct, ...other])
  assert.match(first, /观察记录.*相关记录/s)
  assert.deepEqual(file, before)
})

test('单样本首屏可以直达原证，重复样本首屏只使用文件核验结果和引用', async () => {
  const { file } = await exercise(1)
  assert(refs(callout(buildReport(file))).includes(file.samples[0]!.open!.ref))
  const { file: copy, journal } = await exercise(2)
  for (const sample of copy.samples) {
    sample.file.sha256 = 'ab'.repeat(32)
    sample.file.bytes = 123456
    sample.actions.hash = journal.add(
      sample.id,
      {
        op: 'hash',
        source: 'file',
        coverage: 'complete',
        title: 'NEVER-PUBLISH',
        detail: 'NEVER-PUBLISH'
      },
      {}
    ).id
  }
  assert.equal(revise(copy, 'NEVER-PUBLISH').pairs[0]!.kind, 'duplicate')
  const duplicate = callout(buildReport(copy))
  assert.match(duplicate, /A \/ B.*完整摘要相同/)
  assert.doesNotMatch(duplicate, /电源请求超时|NEVER-PUBLISH|abababab/)
  assert.deepEqual(
    refs(duplicate),
    copy.samples.map((s) => s.actions.hash)
  )
})
