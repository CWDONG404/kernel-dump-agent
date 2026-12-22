import { AppSettingsSchema, type KimiAnalysis, type Rehearsal } from '../shared/contracts'
import { previewLoop, runAgentLoop, type Observation } from './agent-loop'
import { createExample } from './example'
import { shareableEvidence } from './redaction'

// 离线演练只使用内置虚构案例。用一个可复现的规则代替网络决策，仍走相同的工具、轮数和引用校验。
function decideDemo(state: Observation) {
  const bugcheck = state.evidence.find(item => item.category === 'bugcheck')
  const irp = bugcheck?.content.match(/Arguments\s+0x3\s+\S+\s+\S+\s+(\[ADDR_\d+\])/)?.[1]
  if (!state.finish_only) {
    if (irp && state.round === 1 && state.available.some(e => e.command === '!poaction')) {
      return { action: 'trace_reference', reference: irp }
    }
    const useful = state.available.filter(e => ['bugcheck', 'symbols', 'stack'].includes(e.category)
      || e.command === '!analyze -v').slice(0, 4)
    if (useful.length) return { action: 'read_evidence', evidenceIds: useful.map(e => e.evidence_id) }
  }
  const match = irp && state.evidence.find(e => e.command === '!poaction' && e.content.includes(irp))
  const hint = state.evidence.find(e => e.content.includes('Probably caused by : samplebus.sys'))
  const evidenceIds = state.evidence.map(e => e.evidence_id)
  const analysis: KimiAnalysis = {
    summary: match ? '停止码参数 4 与电源队列指向同一条未完成请求。'
      : bugcheck ? '停止码指向电源请求超时，当前未能交叉验证该请求。' : '缺少停止码参数，无法核对故障类型。',
    rootCause: {
      title: match ? '待完成的电源请求' : '缺少能相互印证的记录',
      confidence: match ? 'medium' : 'low',
      explanation: match
        ? '在电源队列中找到了 ' + irp + '。' + (hint ? '自动分析提到了 samplebus.sys，仍需核对它在设备栈中的位置。'
          : '缺少自动分析提供的模块线索。')
        : '本次读取的记录尚不足以将故障定位到某一层驱动。',
      evidenceIds
    },
    hypotheses: [], contributingFactors: [],
    remediation: [match ? '核对同一 IRP 在各层驱动中的完成情况。' : '同时选择停止码与待完成的电源请求，再比较参数 4。'],
    uncertainties: ['现有记录无法确认具体哪一层驱动应当完成请求。']
  }
  return { action: 'finish', analysis }
}

export async function rehearseExample(ids: string[]): Promise<Rehearsal> {
  const selected = shareableEvidence(createExample().evidence).filter(e => ids.includes(e.id))
  if (!selected.length || selected.length !== ids.length) throw new Error('请选择示例中的有效证据')
  const scope = { model: 'offline', settings: AppSettingsSchema.parse({}),
    items: selected.map(({ id, category, title, command, redactedContent }) =>
      ({ id, category, title, command, redactedContent })) }
  const { analysis, trace } = await runAgentLoop({
    scope, initialBody: JSON.stringify(previewLoop(scope)), signal: new AbortController().signal,
    onRound: async () => {},
    decide: async (_, state) => ({ value: { decision: decideDemo(state) } })
  })
  return { trace, analysis }
}
