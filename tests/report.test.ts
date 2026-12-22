import assert from 'node:assert/strict'
import test from 'node:test'
import { buildLocalReport, mergeKimiAnalysis, parseBugcheck, redactReportForExport } from '../src/main/report'
import { evidence, fixedDump, hypothesis } from './fixtures'

test('解析常见 BugCheck 转录', () => {
  assert.deepEqual(parseBugcheck([evidence()]), {
    code: '0x9f',
    name: 'DRIVER_POWER_STATE_FAILURE',
    parameters: ['3', 'ffff800012345678', '0', 'ffff800012345678']
  })
  assert.equal(
    parseBugcheck([evidence({ content: 'DPC_WATCHDOG_VIOLATION (133)' })]).name,
    'DPC_WATCHDOG_VIOLATION'
  )
})

test('单独的调试器候选只有低可信度，技术详情与首屏一致', () => {
  const report = buildLocalReport('11111111-1111-4111-8111-111111111111', fixedDump, [evidence()])
  assert.equal(report.source, 'local')
  assert.equal(report.rootCause.title, 'sample.sys')
  assert.equal(report.rootCause.confidence, 'low')
  assert.equal(report.rootCause.confidence,report.brief?.confidence)
  assert.match(report.rootCause.explanation, /不能单独证明/)
})

test('没有停止码且只有普通栈帧时不指名驱动', () => {
  const stack = evidence({
    id: 'ev-stack',
    category: 'stack',
    content: 'fffff800`00000000 nt!KeBugCheckEx\nfffff800`00000010 vendorflt!CrashPath+0x12',
    redactedContent: '[ADDR_001] nt!KeBugCheckEx\n[ADDR_002] vendorflt!CrashPath+0x12'
  })
  const report = buildLocalReport('11111111-1111-4111-8111-111111111111', fixedDump, [stack])
  assert.equal(report.rootCause.title,'暂时无法定位')
  assert.equal(report.brief?.basis,'none')
  assert.equal(report.rootCause.confidence, 'low')
  assert.doesNotMatch(report.rootCause.explanation,/vendorflt/)
})

test('校验器拒绝 AI 虚构的证据引用', () => {
  const local = buildLocalReport('11111111-1111-4111-8111-111111111111', fixedDump, [evidence()])
  assert.throws(() => mergeKimiAnalysis(local, {
    summary: '结论',
    rootCause: { title: 'sample.sys', confidence: 'high', explanation: '说明', evidenceIds: ['ev-fake'] },
    hypotheses: [hypothesis()],
    contributingFactors: [],
    remediation: ['更新驱动'],
    uncertainties: []
  }, { providerId: 'kimi-open-cn', model: 'kimi-k3' }), /不存在的证据/)
})

test('合法引用可合并为 Kimi 报告', () => {
  const local = buildLocalReport('11111111-1111-4111-8111-111111111111', fixedDump, [evidence()])
  const merged = mergeKimiAnalysis(local, {
    summary: '证据支持 sample.sys 为候选原因。',
    rootCause: { title: 'sample.sys', confidence: 'medium', explanation: '证据一致。', evidenceIds: ['ev-001'] },
    hypotheses: [hypothesis()],
    contributingFactors: [],
    remediation: ['核对驱动版本'],
    uncertainties: ['缺少复现条件']
  }, { providerId: 'kimi-open-cn', model: 'kimi-k3', totalTokens: 100 })
  assert.equal(merged.source, 'kimi')
  assert.equal(merged.apiUsage?.totalTokens, 100)
})

test('JSON 导出视图不包含原始路径或未脱敏证据', () => {
  const raw = evidence({
    content: 'C:\\Users\\Alice\\Desktop\\secret.txt ffff800012345678',
    redactedContent: '[PATH_001:secret.txt] [ADDR_001]'
  })
  const local = buildLocalReport('11111111-1111-4111-8111-111111111111', fixedDump, [raw])
  const serialized = JSON.stringify(redactReportForExport(local))
  assert.doesNotMatch(serialized, /C:\\\\Dumps|Alice|ffff800012345678/)
  assert.match(serialized, /LOCAL_FILE_REFERENCE_REDACTED/)
  assert.match(serialized, /ADDR_001/)
})
