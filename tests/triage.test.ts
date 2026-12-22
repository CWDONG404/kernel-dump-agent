import assert from 'node:assert/strict'
import test from 'node:test'
import { createExample } from '../src/main/example'
import { buildLocalReport } from '../src/main/report'
import { ReviewConsent } from '../src/main/consent'
import { fixedSettings, fixedDump, evidence } from './fixtures'

function reportFor(code: string, arg1: string) {
  return buildLocalReport('unit', fixedDump, [evidence({
    category: 'bugcheck', command: 'ReadBugCheckData',
    content: 'Bugcheck code ' + code + '\nArguments ' + arg1 + ' 0000000000000501 0000000000000500 0000000000000000'
  })])
}

test('同一条电源请求按 64 位地址关联，忽略相近地址和失败的扩展输出', () => {
  const sample = createExample()
  assert.deepEqual(sample.report?.rootCause.evidenceIds, ['ev-001','ev-005','ev-006'])
  const items = sample.evidence.filter(item => item.category === 'bugcheck')
  const irp = evidence({ id: 'ev-008', command: '!irpfind', content: 'Found 0xFFFFA10400000530' })
  const wrong = evidence({ id: 'ev-009', command: '!poaction', content: 'FFFFA10400000531' })
  const failed = evidence({ id: 'ev-010', command: '!poaction', content: 'ffffa10400000530\n[Kernel Dump Agent: command failed with E_FAIL]' })
  const report = buildLocalReport('unit', fixedDump, [...items, irp, wrong, failed])
  assert.deepEqual(report.rootCause.evidenceIds, ['ev-001','ev-008'])
  assert.match(report.rootCause.explanation, /同一地址/)
})

test('0x9F 的 PnP 超时和 IRP 阻塞有不同的建议', () => {
  assert.match(reportFor('0000009F', '0000000000000003').summary, /电源请求/)
  assert.match(reportFor('9F', '4').rootCause.explanation, /PnP/)
  assert.doesNotMatch(reportFor('9F', '4').rootCause.explanation, /IRP/)
  assert.doesNotMatch(reportFor('9F', '5').summary, /电源请求/)
})

test('0x133 区分单次 DPC 超时与累计时间超限', () => {
  assert.match(reportFor('133', '0').summary, /一次 DPC/)
  assert.match(reportFor('00000133', '0000000000000001').summary, /累计/)
})

test('自动分析扩展失败时不采信对应候选，改用低置信堆栈证据', () => {
  const failed = evidence({ content: 'Probably caused by : impossible.sys\n[Kernel Dump Agent: command failed with 0x80004005]' })
  const stack = evidence({ id: 'ev-002', category: 'stack', command: 'kv', content: 'nt!F\nfixture!Worker' })
  const report = buildLocalReport('unit', fixedDump, [failed, stack])
  assert.match(report.rootCause.title, /fixture/)
  assert.equal(report.rootCause.confidence, 'low')
  assert.ok(report.uncertainties.some(text => text.includes('扩展不可用')))
})

test('超过请求上限时只预选可容纳的完整证据，不擅自补选模块清单', () => {
  const gate = new ReviewConsent()
  const ctx = { sessionId: 'test', key: 'unit', settings: fixedSettings }
  const huge = evidence({ content: '测试输出 '.repeat(48000) })
  const modules = evidence({ category: 'modules', id: 'ev-002', content: 'ignored', shareByDefault: false })
  assert.throws(() => gate.preview(ctx, 'model', [huge], ['ev-001']), /512 KiB/)
  const view = gate.preview(ctx, 'model', [huge, modules])
  assert.deepEqual(view.selectedIds, [])
  assert.equal(view.canSend, false)
  const valid = gate.preview(ctx, 'model', [huge, modules, evidence({ id: 'ev-003' })])
  assert.deepEqual(valid.selectedIds, ['ev-003'])
})
