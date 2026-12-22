import {
  KimiAnalysisSchema,
  ReportV1Schema,
  type ApiUsage,
  type DumpMetadata,
  type Evidence,
  type Hypothesis,
  type KimiAnalysis,
  type ReportV1
} from '../shared/contracts'
import { ReviewStopped } from './agent-loop'
import { nowIso } from './utils'
import { createRedactor, displayArgument, redactEvidence } from './redaction'
import { commandFailed, instructionModule } from './triage'
import { diagnose } from './diagnosis'
import { version } from '../../package.json'

const BUGCHECK_NAMES: Record<string, string> = {
  '0x1': 'APC_INDEX_MISMATCH',
  '0xa': 'IRQL_NOT_LESS_OR_EQUAL',
  '0x1a': 'MEMORY_MANAGEMENT',
  '0x3b': 'SYSTEM_SERVICE_EXCEPTION',
  '0x50': 'PAGE_FAULT_IN_NONPAGED_AREA',
  '0x7e': 'SYSTEM_THREAD_EXCEPTION_NOT_HANDLED',
  '0x1000007e': 'SYSTEM_THREAD_EXCEPTION_NOT_HANDLED_M',
  '0x1e': 'KMODE_EXCEPTION_NOT_HANDLED',
  '0x7a': 'KERNEL_DATA_INPAGE_ERROR',
  '0xef': 'CRITICAL_PROCESS_DIED',
  '0xf4': 'CRITICAL_OBJECT_TERMINATION',
  '0x9f': 'DRIVER_POWER_STATE_FAILURE',
  '0x101': 'CLOCK_WATCHDOG_TIMEOUT',
  '0x124': 'WHEA_UNCORRECTABLE_ERROR',
  '0x133': 'DPC_WATCHDOG_VIOLATION',
  '0x139': 'KERNEL_SECURITY_CHECK_FAILURE',
  '0x154': 'UNEXPECTED_STORE_EXCEPTION',
  '0xd1': 'DRIVER_IRQL_NOT_LESS_OR_EQUAL'
}

function normalizeBugcheck(code: string): string {
  const digits = code.toLowerCase().replace(/^0x/, '').replace(/^0+/, '')
  return `0x${digits || '0'}`
}

export function parseBugcheck(evidence: Evidence[]): { code: string; name: string; parameters: string[] } {
  // .bugcheck 的数字字段优先。kv 和模块清单常出现类似 NAME(abcdef) 的普通符号。
  const usable = evidence.filter(item => !commandFailed(item.content))
  const diagnostic = usable.filter(item => item.category === 'diagnostic')
  const sources = [...usable.filter(item => item.category === 'bugcheck'), ...diagnostic]
  const named = diagnostic.map(item =>
    item.content.match(/^\s*([A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+)\s*\((?:0x)?([0-9a-fA-F]{1,8})\)\s*$/m)
  ).find(Boolean)
  for (const item of sources) {
    const standard = item.content.match(/\bBugCheck\s+(?:0x)?([0-9a-f]{1,8})\s*,\s*\{([^}]*)\}/i)
    const direct = item.content.match(/\bBugcheck\s+code\s*[:=]?\s*(?:0x)?([0-9a-f]{1,8})\b/i)
    const digits = standard?.[1] ?? direct?.[1]
    if (!digits) continue
    const code = normalizeBugcheck(digits)
    const args = standard?.[2] ?? item.content.match(/^\s*(?:Arguments?|Parameters?)\s*[:=]?\s*((?:(?:0x)?[0-9a-f`]+|\[ADDR_\d+\]|[, \t])+)/im)?.[1]
    const parameters = args?.split(/[\s,]+/).filter(Boolean).slice(0, 4) ?? []
    const printed = named?.[2] && normalizeBugcheck(named[2]) === code ? named[1] : undefined
    return { code, name: BUGCHECK_NAMES[code] ?? printed ?? 'UNKNOWN_BUGCHECK', parameters }
  }
  const code = named?.[2] ? normalizeBugcheck(named[2]) : 'unknown'
  return { code, name: BUGCHECK_NAMES[code] ?? named?.[1] ?? 'UNKNOWN_BUGCHECK', parameters: [] }
}

function symbolHealth(evidence: Evidence[]): ReportV1['symbolHealth'] {
  const symbolEvidence = evidence.filter(item => item.category === 'symbols' && item.command !== '.sympath')
  const final = symbolEvidence.filter(e=>e.command==='KernelSymbols').at(-1)?.content.trim()
  if (final === 'Kernel symbols loaded') return {status:'healthy',summary:'已核对 Windows 内核符号。第三方驱动可能只有模块偏移。'}
  if (final === 'Kernel symbols unavailable') return {status:'unavailable',summary:'未匹配到 Windows 内核符号。已使用可读取的模块和现场数据。'}
  const text = symbolEvidence.map((item) => item.content).join('\n')
  const hasSymbols = /(?:kernel|nt)\s+symbols?\s+loaded|symbols? loaded for|loading kernel symbols[\s.]*\n\s*\.+/i.test(text)
  const missing = /symbols? unavailable|engine unavailable|无法加载|not found|no symbols? (?:loaded|available)|symbols? (?:not loaded|could not be loaded)/i.test(text)
  if (!text.trim() || ((missing || commandFailed(text)) && !hasSymbols)) {
    return { status: 'unavailable', summary: '未获得可验证的符号加载结果。' }
  }
  if (missing || /warning|mismatch|deferred|unable|error|failed|truncated/i.test(text)) {
    return { status: 'partial', summary: '部分符号未加载，相关函数名和栈帧可能不完整。' }
  }
  if (!hasSymbols) return { status: 'unavailable', summary: '符号输出中缺少明确的加载结果。' }
  return { status: 'healthy', summary: '调试器报告已加载符号，未发现明显警告。' }
}

export function buildLocalReport(
  sessionId: string,
  dump: DumpMetadata,
  evidence: Evidence[],
  hypotheses: Hypothesis[] = []
): ReportV1 {
  const bugcheck = parseBugcheck(evidence)
  const brief = diagnose(bugcheck, evidence)
  const owner = instructionModule(bugcheck,evidence)
  const analysis = evidence.find(item=>item.category==='diagnostic' && !commandFailed(item.content) &&
    /Probably caused by\s*:\s*[\w.-]+\.sys\b/i.test(item.content))
  const automatic = analysis?.content.match(/Probably caused by\s*:\s*([\w.-]+)\.sys\b/i)?.[1]
  const mismatch = automatic && owner && owner.name.toLowerCase().replace(/\.sys$/, '') !== automatic.toLowerCase()
    ? '自动分析的候选与故障指令所在模块不同。请先核对调用关系，不能据此指定责任驱动。' : undefined
  const incompleteStack = evidence.some(item => item.category === 'stack' &&
    /incomplete stack|stack unwind information not available|following frames may be wrong|output truncated|已截断/i.test(item.content))
  const clipped = evidence.some(item => /output truncated|已截断/i.test(item.content))
  // 首屏、技术详情、复制和导出共用同一个结论。冲突时保留调试器原始提名作为低可信的分歧线索。
  if (mismatch && automatic && analysis) hypotheses = [...hypotheses, {
    id:'hypothesis-mismatch',title:automatic + '.sys',confidence:'low',status:'candidate',
    rationale:mismatch,evidenceIds:[analysis.id],updatedAt:nowIso()
  }]
  const extensionFailure = evidence.some(item => item.command === '!analyze -v' && commandFailed(item.content))
  return ReportV1Schema.parse({
    schemaVersion: 1,
    brief,
    sessionId,
    generatedAt: nowIso(),
    analyzerVersion: version,
    source: 'local',
    dump,
    bugcheck,
    symbolHealth: symbolHealth(evidence),
    summary: brief.cause,
    rootCause: {
      title: brief.subject, confidence: brief.confidence,
      explanation: brief.reasons.map(r=>r.text).join('') + brief.limit,
      evidenceIds: [...new Set(brief.reasons.flatMap(r=>r.evidenceIds))]
    },
    hypotheses: hypotheses.map(h=>({...h,confidence:'low'})),
    contributingFactors: [],
    remediation: [brief.next],
    uncertainties: [
      ...(mismatch ? [mismatch] : []),
      ...(incompleteStack ? ['调用栈不完整，部分帧可能不可靠。'] : []),
      ...(clipped ? ['调试输出有截断，缺少记录不能视为排除依据。'] : []),
      ...(extensionFailure ? ['自动分析扩展不可用，本次仅依据停止码、堆栈和其他已取得的输出。'] : []),
      brief.limit,
      ...(symbolHealth(evidence).status === 'healthy' ? [] : ['符号质量不足可能影响堆栈与模块归因。'])
    ],
    evidence
  })
}

// 一条 .sys 线索至少要能在对应记录中找到同名驱动、栈模块或设备对象。
// 仅核对可验证的名称与编号，不能据此证明驱动负有责任。
export function checkGrounding(analysis: KimiAnalysis, sent: Evidence[]) {
  const records = new Map(sent.map(item => [item.id, item.redactedContent]))
  const check = (claim: string, ids: readonly string[]) => {
    const source = ids.map(id => records.get(id) ?? '').join('\n')
    for (const [file] of claim.matchAll(/(?<![\w.-])[\w-][\w.-]{0,100}\.sys\b/gi)) {
      const name = file.slice(0, -4).replaceAll('.', '\\.')
      if (!new RegExp('(?:^|[^\\w.-])' + name + '(?:\\.sys\\b|!|\\+0x|(?=\\s|$))', 'im').test(source)) {
        throw new ReviewStopped('复核提到的驱动名缺少对应证据')
      }
    }
    for (const [alias] of claim.matchAll(/\[ADDR_\d+\]/g)) {
      if (!source.includes(alias)) throw new ReviewStopped('复核中的地址代号与证据不符')
    }
  }
  check([analysis.summary, ...analysis.contributingFactors, ...analysis.remediation, ...analysis.uncertainties].join('\n'),
    [...records.keys()])
  const root = analysis.rootCause
  check(root.title + '\n' + root.explanation, root.evidenceIds)
  for (const item of analysis.hypotheses) check(item.title + '\n' + item.rationale, item.evidenceIds)
}

export function mergeKimiAnalysis(
  localReport: ReportV1,
  analysis: KimiAnalysis,
  apiUsage: ApiUsage,
  sentIds: readonly string[] = localReport.evidence.map(item => item.id)
): ReportV1 {
  const parsed = KimiAnalysisSchema.parse(analysis)
  const sent = new Set(sentIds)
  const validIds = new Set(localReport.evidence.filter(item => sent.has(item.id)).map(item => item.id))
  const referenced = [
    ...parsed.rootCause.evidenceIds,
    ...parsed.hypotheses.flatMap((item) => item.evidenceIds)
  ]
  const invalid = referenced.filter((id) => !validIds.has(id))
  if (invalid.length) throw new Error(`AI 报告引用了不存在的证据：${[...new Set(invalid)].join(', ')}`)
  const read = redactEvidence(localReport.evidence).filter(item => validIds.has(item.id))
  checkGrounding(parsed, read)
  if (new Set(parsed.hypotheses.map(h => h.id)).size !== parsed.hypotheses.length) {
    throw new Error('候选原因的编号重复')
  }
  const incomplete = localReport.symbolHealth.status !== 'healthy'
  const localLimits = localReport.uncertainties.filter(s => /扩展不可用|所在模块不同|调用栈不完整|输出有截断/.test(s))
  const limited = incomplete || localLimits.length > 0 || !read.some(e => e.category === 'stack') || read.length < 2 ||
    read.some(e => /incomplete stack|output truncated|已截断|symbols? unavailable/i.test(e.redactedContent))
  const limit = (value: 'low' | 'medium' | 'high') => limited && value === 'high' ? 'medium' as const : value
  return ReportV1Schema.parse({
    ...localReport,
    generatedAt: nowIso(),
    source: 'kimi',
    joint: undefined,
    summary: parsed.summary,
    rootCause: { ...parsed.rootCause, confidence: limit(parsed.rootCause.confidence) },
    hypotheses: parsed.hypotheses.map((item, i) => ({
      ...item, confidence: limit(item.confidence), updatedAt: nowIso(), id: 'hypothesis-' + (i + 1)
    })),
    contributingFactors: parsed.contributingFactors,
    remediation: parsed.remediation,
    uncertainties: [...new Set([...parsed.uncertainties,
      ...localLimits,
      ...(!read.some(e => e.category === 'stack') ? ['本次复核未读取故障线程调用栈。'] : []),
      ...(incomplete ? [localReport.symbolHealth.summary] : [])])],
    apiUsage
  })
}

export function redactReportForExport(report: ReportV1): ReportV1 {
  // 对旧版会话重新执行当前规则，不信任磁盘中缓存的 redactedContent。
  const scrub = createRedactor()
  const clean = (text: string) => scrub(report.dump.fileName
    ? text.replaceAll(report.dump.fileName, '[DUMP_REDACTED]') : text)
  const evidence = redactEvidence(report.evidence, clean).map(item => ({
    ...item,
    content: item.redactedContent
  }))
  return ReportV1Schema.parse({
    ...report,
    sessionId: 'export',
    dump: {
      path: '[LOCAL_FILE_REFERENCE_REDACTED]',
      fileName: 'kernel.dmp',
      fingerprint: '',
      lastModified: '',
      size: report.dump.size,
      architecture: clean(report.dump.architecture),
      dumpClass: clean(report.dump.dumpClass)
    },
    bugcheck: { code: clean(report.bugcheck.code), name: clean(report.bugcheck.name), parameters: report.bugcheck.parameters.map((p, i) => clean(displayArgument(report.bugcheck.code, i, p))) },
    brief: report.brief ? {
      ...report.brief,
      cause: clean(report.brief.cause), subject: clean(report.brief.subject),
      offset: report.brief.offset ? clean(report.brief.offset) : undefined,
      next: clean(report.brief.next), limit: clean(report.brief.limit),
      reasons: report.brief.reasons.map(r=>({ text: clean(r.text), evidenceIds: r.evidenceIds }))
    } : undefined,
    joint: report.joint ? {
      insight: clean(report.joint.insight), next: clean(report.joint.next),
      rounds: report.joint.rounds.map(r=>({ question: clean(r.question), result: clean(r.result), evidenceIds: r.evidenceIds }))
    } : undefined,
    summary: clean(report.summary),
    symbolHealth: { ...report.symbolHealth, summary: clean(report.symbolHealth.summary) },
    rootCause: {
      ...report.rootCause,
      title: clean(report.rootCause.title),
      explanation: clean(report.rootCause.explanation)
    },
    hypotheses: report.hypotheses.map((item, i) => ({
      ...item, id: 'hypothesis-' + (i + 1), title: clean(item.title),
      rationale: clean(item.rationale), updatedAt: report.generatedAt
    })),
    contributingFactors: report.contributingFactors.map(clean),
    remediation: report.remediation.map(clean),
    uncertainties: report.uncertainties.map(clean),
    apiUsage: report.apiUsage ? { ...report.apiUsage, model: clean(report.apiUsage.model), requestId: undefined } : undefined,
    evidence
  })
}
