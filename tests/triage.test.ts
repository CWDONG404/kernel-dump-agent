import { argumentLabels } from '../src/shared/bugcheck'
import { instructionModule } from '../src/main/triage'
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

test('自动分析扩展失败时，普通栈帧不足以支持提名驱动', () => {
  const failed = evidence({ content: 'Probably caused by : impossible.sys\n[Kernel Dump Agent: command failed with 0x80004005]' })
  const stack = evidence({ id: 'ev-002', category: 'stack', command: 'kv', content: 'nt!F\nfixture!Worker' })
  const report = buildLocalReport('unit', fixedDump, [failed, stack])
  assert.equal(report.rootCause.title,'暂时无法定位')
  assert.deepEqual(report.hypotheses,[])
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

test('六类补充规则的参数名、核查条件和来源一致，未知分支不套用别的含义', () => {
  for (const [code, expected, label] of [
    ['A', /IRQL/, '访问地址'], ['D1', /驱动/, '访问地址'], ['50', /无效/, '访问地址'],
    ['3B', /系统服务/, '异常代码'], ['7E', /系统线程/, '异常代码'], ['124', /WHEA/, '错误来源']
  ] as const) {
    const report = reportFor(code, '1')
    assert.match(report.summary, expected)
    assert.equal(report.rootCause.evidenceIds[0], 'ev-001')
    assert.equal(argumentLabels(report.bugcheck.code, '1')[0], label)
  }
  assert.deepEqual(argumentLabels('0x9f', '0x5'), [])
  assert.deepEqual(argumentLabels('0x133'), [])
  assert.equal(argumentLabels('0x133','0x0')[2], '允许节拍')
  assert.equal(argumentLabels('0x9f','0x4')[2], '持锁线程')
})

test('只定位完整故障指令所在区间，右端开区间、重叠和截断均不猜测', () => {
  const module = evidence({ id: 'ev-012', command: 'lm t n', category: 'modules',
    content: 'fffff803`00000000  fffff803`00003000   fixture_drv' })
  const source = evidence({ id: 'ev-001', category: 'bugcheck', command: 'ReadBugCheckData',
    content: 'Bugcheck code 000000D1\nArguments 0 2 0 fffff80300000000' })
  const report = buildLocalReport('unit', fixedDump, [source, module])
  assert.match(report.rootCause.title, /fixture_drv/)
  assert.deepEqual(report.rootCause.evidenceIds, ['ev-001','ev-012'])
  assert.equal(report.rootCause.confidence, 'low')
  const check = report.bugcheck
  assert.equal(instructionModule(check, [module])?.name, 'fixture_drv')
  assert.equal(instructionModule(check, [module, module]), undefined)
  assert.equal(instructionModule(check, [{ ...module, content: module.content + '\noutput truncated' }]), undefined)
  check.parameters[3] = 'fffff80300003000'
  assert.equal(instructionModule(check, [module]), undefined)
  check.parameters[3] = 'fffff80300002fff'
  assert.equal(instructionModule(check, [module])?.name, 'fixture_drv')
  check.parameters[3] = 'fffff803'
  assert.equal(instructionModule(check, [module]), undefined)
})

test('出现自动候选与指令模块不一致时同时保留来源，并降低置信度', () => {
  const stop = evidence({ category: 'bugcheck', command: 'ReadBugCheckData',
    content: 'Bugcheck code 000000D1\nArguments 0 2 0 fffff80300000010' })
  const modules = evidence({ id: 'ev-002', category: 'modules', command: 'lm t n',
    content: 'fffff80300000000 fffff80300002000 actual\nUnloaded modules:\nfffff80300000000 fffff80300002000 previous' })
  const automatic = evidence({ id: 'ev-003', content: 'Probably caused by : another.sys ( another!Start )' })
  const report = buildLocalReport('unit', fixedDump, [stop, modules, automatic])
  assert.match(report.rootCause.explanation, /actual/)
  assert.equal(report.rootCause.confidence, 'low')
  assert.equal(report.hypotheses[0]?.confidence, 'low')
  assert.ok(report.uncertainties.some(t => t.includes('所在模块不同')))
  assert.deepEqual(report.rootCause.evidenceIds.sort(), ['ev-001', 'ev-002', 'ev-003'])
  const check = report.bugcheck
  check.parameters[3] = 'fffff8030000'
  const lower = { ...modules, content: '0000fffff8030000 0000fffff8031000 short' }
  assert.equal(instructionModule(check, [lower]), undefined)
})

test('无明确加载结果时不报符号正常，栈帧不可靠和截断分别提示', () => {
  const reportWith = (content: string) => buildLocalReport('unit', fixedDump, [
    evidence({ id: 'ev-002', category: 'symbols', command: '.reload', content }),
    evidence({ id: 'ev-003', category: 'stack', command: 'kv',
      content: 'WARNING: Stack unwind information not available. Following frames may be wrong.\n[Kernel Dump Agent: output truncated at 2 MiB]' }),
    evidence({ content: 'Probably caused by : ntkrnlmp.exe' })
  ])
  assert.equal(reportWith('No symbols loaded').symbolHealth.status, 'unavailable')
  assert.equal(reportWith('Symbol search path is set').symbolHealth.status, 'unavailable')
  const report = reportWith('Kernel symbols loaded')
  assert.equal(report.symbolHealth.status, 'healthy')
  assert.equal(report.rootCause.confidence, 'low')
  assert.ok(report.uncertainties.some(t => t.includes('栈不完整')))
  assert.ok(report.uncertainties.some(t => t.includes('截断')))
})
