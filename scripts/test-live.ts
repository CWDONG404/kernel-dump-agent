// 仅在手工运行时调用 Kimi Code。没有文件路径参数，只接受下方虚构场景。
import assert from 'node:assert/strict'
import { runAgentLoop, type AgentScope } from '../src/main/agent-loop'
import { ReviewConsent } from '../src/main/consent'
import { buildLocalReport, mergeKimiAnalysis, redactReportForExport } from '../src/main/report'
import { redactText } from '../src/main/redaction'
import { KimiClient } from '../src/main/kimi-client'
import { AppSettingsSchema } from '../src/shared/contracts'

const [scenario, ...flags] = process.argv.slice(2)
if (!scenario || !['power', 'watchdog'].includes(scenario) || flags.some(f => f !== '--summary')) {
  throw new Error('请明确指定 power 或 watchdog，仅支持可选参数 --summary。联调会产生模型请求。')
}
const key = process.env.KIMI_API_KEY?.trim()
if (!key?.startsWith('sk-kimi-')) throw new Error('需要通过环境变量提供 Kimi Code 凭据')
const preset = { id: 'kimi-code', name: 'Kimi Code', baseUrl: 'https://api.kimi.com/coding/v1', defaultModel: 'k3.1-pro' } as const
const settings = AppSettingsSchema.parse({ selectedProviderId: 'kimi-code', reasoningEffort: 'high', maxCompletionTokens: 8192 })
const power: AgentScope['items'] = [
  { id: 'ev-001', category: 'bugcheck', title: '停止码', command: '.bugcheck',
    redactedContent: 'Bugcheck code 0000009F\nArguments 0x3 [ADDR_001] [ADDR_002] [ADDR_003]' },
  { id: 'ev-002', category: 'stack', title: '故障线程栈', command: 'kv',
    redactedContent: 'nt!KeBugCheckEx\nnt!PopIrpWatchdogBugcheck\nnt!PopIrpWatchdog' },
  { id: 'ev-003', category: 'diagnostic', title: '电源工作队列', command: '!poaction',
    redactedContent: 'Outstanding power IRPs\nIRP [ADDR_003] PDO [ADDR_001] Device \\Driver\\FixtureHub\nIRP_MN_SET_POWER    Pending' },
  { id: 'ev-004', category: 'symbols', title: '符号', command: '.reload',
    redactedContent: 'Kernel symbols loaded. WARNING: FixtureHub.sys private symbols unavailable' }
]
const watchdog: AgentScope['items'] = [
  { id: 'ev-001', category: 'bugcheck', title: '停止码和参数', command: '.bugcheck',
    redactedContent: 'Bugcheck code 00000133\nArguments 0x1 0x1e00 [ADDR_001] 0x0' },
  { id: 'ev-002', category: 'stack', title: '故障线程栈', command: 'kv',
    redactedContent: 'nt!KeBugCheckEx\nnt!KeAccumulateTicks\nnt!KiUpdateRunTime\nnt!KiRetireDpcList\nTimerFixture!Tick' },
  { id: 'ev-003', category: 'diagnostic', title: '自动分析', command: '!analyze -v',
    redactedContent: 'DPC_WATCHDOG_VIOLATION (133)\nProbably caused by : TimerFixture.sys\nWarning: Incomplete stack' }
]

const client = new KimiClient()
const signal = AbortSignal.timeout(300_000)
const watchdogCase = scenario === 'watchdog'
const records = (watchdogCase ? watchdog : power).map(item => ({
  ...item, content: item.redactedContent.replace(/\[ADDR_(\d{3})\]/g, 'ffffbeef00000$1'),
  shareByDefault: true, createdAt: '2026-01-01T00:00:00Z'
}))
const context = { sessionId: 'synthetic', key, settings }
const local = buildLocalReport(context.sessionId, {
  path: '', fileName: 'fixture.dmp', size: 0, lastModified: '', fingerprint: '', architecture: 'x64', dumpClass: 'kernel dump'
}, records)
const gate = new ReviewConsent()
const preview = gate.preview(context, preset.defaultModel, records, undefined, 'loop')
const { scope, body: initialBody } = gate.consume(context, preview.previewId)
assert.ok(scope && initialBody === JSON.stringify(preview.request))
const calls: number[] = []
const started = performance.now()
try {
  const { trace, analysis, usage } = await runAgentLoop({
    scope, signal, initialBody,
    onRound: async step => { console.log('观察', step.round, step.tool, step.addedIds.join(',')) },
    decide: async (body, observation) => {
      assert.ok(!body.includes(key))
      assert.ok(!/ffffbeef|fixture\.dmp|authorization|synthetic/i.test(body))
      calls.push(observation.round)
      return client.completeJson({ preset, key, body, signal })
    }
  })
  assert.ok(usage)
  const report = mergeKimiAnalysis(local, analysis, usage, trace.rounds.flatMap(step => step.addedIds))
  const output = JSON.stringify(redactReportForExport({ ...report, review: trace }))
  assert.ok(!output.includes(key) && !/ffffbeef|fixture\.dmp/i.test(output))
  const text = [analysis.summary, analysis.rootCause.title, analysis.rootCause.explanation, ...analysis.uncertainties].join(' ')
  const checks = {
    examinedMore: calls.length > 1, citesDirect: analysis.rootCause.evidenceIds.includes('ev-001'),
    coversFinding: watchdogCase ? /累计|累积|cumulativ/i.test(text) : /电源|IRP/i.test(text),
    qualification: /不足|尚|不能|未能|不[可足]|无法|缺|需|有限|不确定|不能据此|待核|不完整|未提供/.test(text),
    suggestsNext: analysis.remediation.length > 0,
    acknowledgesGap: analysis.uncertainties.length > 0
  }
  console.log(JSON.stringify({ scenario, rounds: calls.length,
    stop: trace.stop, references: analysis.rootCause.evidenceIds, confidence: analysis.rootCause.confidence,
    checkedConfidence: report.rootCause.confidence, checks, model: usage.model, tokens: usage.totalTokens, seconds: Math.round((performance.now() - started) / 1000) }))
  if (flags.includes('--summary')) {
    console.log(redactText(text.replaceAll(key, '[hidden]')).replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 720))
  }
  if (Object.values(checks).some(ok => !ok)) process.exitCode = 2
} catch (error) {
  const message = error instanceof Error ? error.message : ''
  console.error('联调未完成', message.match(/HTTP \d{3}/)?.[0] ??
    (/^[\u4e00-\u9fa5A-Za-z ，。]+$/.test(message) && message.length < 70 && !message.includes(key)
      ? message : '网络、超时或响应异常'))
  process.exitCode = 1
}
