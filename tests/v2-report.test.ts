import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { Collector } from '../src/main/v2/collector'
import { Journal, newCase } from '../src/main/v2/journal'
import { revise } from '../src/main/v2/judgment'
import { createExercise } from '../src/main/v2/replay'
import { buildReport, bugSummary, type ReportOptions } from '../src/main/v2/reports'
import type { CaseFile, Replay } from '../src/shared/v2/case'

const privateField = 'INTERNAL-FIELD-DO-NOT-PUBLISH'
const note = 'RETEST-NOTE-ONLY'
const malformed = '</style><script>throw 1</script><img src="https://fixture.example.invalid"><svg onload="throw 2">&'
const marker = privateField + malformed
const representations = (file: CaseFile, options?: ReportOptions) => [buildReport(file, options), bugSummary(file, options)]
async function fixture(kind: Replay = 'counterexample') {
  const file = createExercise(kind)
  const journal = new Journal(file)
  const collector = new Collector(journal)
  const { signal } = new AbortController()
  await collector.initial(file.samples, signal)
  await collector.run({ sample: 'B', op: 'wait' }, marker, signal)
  await collector.run({ sample: 'C', op: 'wait' }, marker, signal)
  revise(file, marker)
  const ref = journal.add('all', {
    op: 'experiment', title: marker, detail: marker, source: 'manual', coverage: 'complete'
  }, marker).id
  file.experiments.push({
    id: marker, target: 'all', at: marker, build: 'RETEST-BUILD', scene: 'RETEST-SCENE',
    outcome: 'notReached', runs: 3, note: note + '\u202e' + malformed, ref
  })
  file.turns.push({
    id: marker, at: marker, goal: marker, scope: 'all', method: 'model', strategy: 'B+',
    startVersion: 1, endVersion: 2, hypotheses: [{
      id: marker, title: marker, prediction: marker, verdict: 'challenged', support: [], against: [ref], next: marker
    }],
    steps: [{ sample: 'A', title: marker, purpose: marker, outcome: marker, source: 'model', refs: [ref], ms: 1 }],
    answer: marker, refs: [ref], stop: marker, modelName: marker, modelNote: marker,
    calls: 1, actions: 2, elapsedMs: 123
  })
  file.title = marker
  file.id = marker
  file.notices.push(marker)
  file.grant = {
    configId: marker, endpoint: marker, provider: marker, model: marker, scope: ['A'],
    fields: { names: true, versions: true, question: true }, created: marker, expires: marker,
    remaining: 2, byteBalance: 1000, pause: false
  }
  for (const s of file.samples) {
    s.file.name = 'NEVER-SHARE.dmp'
    s.file.path = 'D:\\Fixture\\' + s.file.name
    s.file.sha256 = privateField
    s.roots = [marker]
    s.open!.value.symbolPath = marker
    s.open!.value.dumpClass = marker
    s.waits!.value.basis = marker
    s.waits!.value.phase = marker
    s.error = marker
    for (const m of s.modules) {
      m.pdbName = 'PRIVATE.pdb'
      m.pdbPath = marker
      m.source = marker
      m.reason = marker
    }
  }
  for (const e of file.evidence) {
    e.title = marker
    e.detail = marker
    e.purpose = marker
    e.digest = privateField
    e.instance = marker
  }
  for (const j of file.judgments) {
    j.changes = [marker]
    for (const p of j.pairs) p.reason = p.next = marker
    for (const f of j.findings) {
      f.summary = f.headline = f.location = f.name = f.next = marker
      f.gaps = [marker]
      for (const c of f.candidates) c.reason = c.against = c.next = marker
    }
  }
  return file
}

function checkLinks(html: string) {
  const anchors = [...html.matchAll(/\sid="([^"]+)"/g)].map(x => x[1])
  const hrefs = [...html.matchAll(/\shref="([^"]+)"/g)].map(x => x[1]!)
  assert.equal(anchors.length, new Set(anchors).size)
  assert(hrefs.includes('#E001'))
  for (const href of hrefs) {
    assert(href.startsWith('#'))
    assert(anchors.includes(href.slice(1)), href)
  }
}

test('默认导出从结构化事实重建，不带路径、对话、模块、版本、备注或调试原文', async () => {
  const file = await fixture()
  const before = structuredClone(file)
  for (const text of representations(file)) {
    for (const term of [privateField, 'Fixture', 'NEVER-SHARE', 'PRIVATE.pdb', note, 'RETEST-BUILD', 'RETEST-SCENE',
      'AsterFlt', 'OrbitBus', 'ntoskrnl', '2.4.8.0', '26100', '0xffff', 'D0 → D3', 'example.invalid']) {
      assert(!text.includes(term), term)
    }
    for (const term of ['合成回放', '0x9F', 'DRIVER_POWER_STATE_FAILURE', 'M01', 'B / C', '反例', '已交给下层',
      '交接', '未到达目标路径', '不能计作通过', 'E001']) assert(text.includes(term), term)
  }
  assert.deepEqual(file, before)
  assert.equal(buildReport(file), buildReport(before))
  assert.equal(bugSummary(file), bugSummary(before))
  const html = buildReport(file)
  assert(html.includes('判断版本') && html.includes('v1') && html.includes('v2') && html.includes('模型辅助'))
  checkLinks(html)
})

test('三种选项独立、必须为真值布尔，人工复测文本始终不可执行', async () => {
  const file = await fixture()
  for (const names of [false, true]) for (const versions of [false, true]) for (const notes of [false, true]) {
    for (const text of representations(file, { names, versions, notes })) {
      assert.equal(text.includes('AsterFlt.sys'), names)
      assert.equal(text.includes('2.4.8.0'), versions)
      assert.equal(text.includes('26100'), versions)
      for (const value of [note, 'RETEST-SCENE', 'RETEST-BUILD', '可能带有敏感信息']) assert.equal(text.includes(value), notes)
      for (const value of [privateField, 'NEVER-SHARE', 'PRIVATE.pdb', '\u202e', '<script', '<img', '<svg']) {
        assert(!text.includes(value), value)
      }
    }
  }
  const untrusted = { names: 'true', versions: 1, notes: 'false' } as unknown as ReportOptions
  assert.equal(buildReport(file, untrusted), buildReport(file))
  const html = buildReport(file, { names: true, versions: true, notes: true })
  assert(html.includes('&lt;script&gt;'))
  assert(!/<(?:base|iframe|object|embed|link|form|audio|video)\b/i.test(html))
  assert(!/\burl\s*\(|@import/.test(html))
  assert(html.includes("default-src 'none'") && html.includes("script-src 'none'") && html.includes("connect-src 'none'"))
  const css = /<style>([\s\S]+?)<\/style>/.exec(html)?.[1]
  assert(css)
  assert(html.includes("style-src 'sha256-" + createHash('sha256').update(css).digest('base64') + "'"))
  assert(css.includes('@media print') && css.includes('max-width:720px'))
  checkLinks(html)
})

test('模块路径和异常版本不会借由选项导出，查不到编号时明确报告缺口', async () => {
  const file = await fixture()
  const s = file.samples[0]!
  const module = s.modules.find(m => m.name === 'AsterFlt.sys')!
  module.name = 'D:\\Fixture\\PRIVATE.sys'
  const candidate = file.judgments.at(-1)!.findings[0]!.candidates[0]!
  candidate.name = marker
  candidate.version = marker
  candidate.refs.push('E999', marker)
  file.evidence[1]!.id = marker
  file.evidence[2]!.id = 'E004'
  file.evidence[3]!.id = 'E004'
  file.evidence[4]!.op = marker
  const html = buildReport(file, { names: true, versions: true })
  for (const text of [privateField, 'PRIVATE.sys', 'Fixture', 'href="#E999"', 'id="E004"', 'href="#E004"']) {
    assert(!html.includes(text), text)
  }
  assert(html.includes('编号异常') && html.includes('无法定位') && html.includes('版本未核实'))
  checkLinks(html)
})

test('指向替代记录和四位证据编号，符号变化保留前后差异', async () => {
  const file = await fixture()
  const s = file.samples[0]!
  const after = s.modules[1]!
  const before = { ...after, symbolState: 'not_found' as const }
  file.evidence.push({ ...file.evidence[0]!, id: 'E1000', source: 'symbols', replaces: 'E001' })
  s.symbols.push({ moduleId: after.id, before, after, ref: 'E1000', at: marker, status: marker, detail: marker })
  const html = buildReport(file)
  for (const text of ['id="E1000"', 'href="#E1000"', '符号复核', '未找到', '已匹配', '替代的记录']) assert(html.includes(text))
  assert(!html.includes(privateField))
  checkLinks(html)
})

test('合查、反例和证据缺口不会被归为同一结论', async () => {
  for (const [kind, expected] of [['similar', '疑似共同机制'], ['counterexample', '存在反例'], ['partial', '证据不足']] as const) {
    const file = await fixture(kind)
    for (const text of representations(file)) {
      assert(text.includes(expected), kind)
      assert.equal(text.includes('分开复现'), kind === 'counterexample')
      assert.equal(text.includes('优先核对共同的等待条件'), kind === 'similar')
    }
  }
})

test('无样本与现场矛盾保留明确限制，不据冲突推断责任', async () => {
  const empty = newCase(marker)
  assert(buildReport(empty).includes('尚无证据记录'))
  assert(!bugSummary(empty).includes(privateField))
  const file = await fixture()
  file.samples.splice(1)
  const s = file.samples[0]!
  s.power = undefined
  s.waits = undefined
  s.open!.value.code = 0x7e
  const m = s.modules[1]!
  s.fault = { ref: 'E002', value: {
    ip: m.base, moduleId: m.id, mapping: 'unique', contextIP: 'mismatch', exceptionRecord: 'match', symbol: marker
  } }
  revise(file, marker)
  for (const text of representations(file)) {
    assert(text.includes('0x7E') && text.includes('记录冲突'))
    assert(text.includes('暂缓归属'))
    assert(!text.includes(privateField))
  }
})
