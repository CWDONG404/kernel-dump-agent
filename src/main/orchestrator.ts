import { randomUUID } from 'node:crypto'
import { EXAMPLE_ID } from '../shared/constants'
import type { AnalysisEvent, AnalysisState, Evidence, NativeEvent, ReportV1, ReviewMode, ReviewRound, ReviewTrace, SessionSummary } from '../shared/contracts'
import { ReviewStopped, runAgentLoop } from './agent-loop'
import { ReviewConsent } from './consent'
import { createExample } from './example'
import { KimiClient } from './kimi-client'
import type { NativeRunner } from './native-runner'
import type { ProviderService } from './provider-service'
import { canShare, redactEvidence, redactText } from './redaction'
import { buildLocalReport, mergeKimiAnalysis } from './report'
import type { SessionStore } from './session-store'
import { localReport } from './session-view'
import { commandFailed } from './triage'
import { ensureDirectory, errorMessage, nowIso } from './utils'

type Engine = Pick<NativeRunner, 'inspectDump' | 'run' | 'cancel'>
type Providers = Pick<ProviderService, 'getSettings' | 'getKey' | 'getPreset' | 'getModel'>
type Review = ReturnType<ReviewConsent['consume']>

export class AnalysisOrchestrator {
  private readonly consent = new ReviewConsent()
  private active?: { id: string; controller: AbortController }

  constructor(
    private readonly store: SessionStore,
    private readonly providers: Providers,
    private readonly symbolCache: string,
    private readonly sink: (event: AnalysisEvent) => void,
    private readonly engine: Engine,
    private readonly client: Pick<KimiClient, 'analyze'> & Partial<Pick<KimiClient, 'completeJson'>> = new KimiClient()
  ) {}

  async initialize(): Promise<void> {
    await Promise.all([this.store.initialize(), ensureDirectory(this.symbolCache)])
  }

  get busy() { return !!this.active }

  private reserve(id: string) {
    if (this.active) throw new Error('已有分析任务正在运行')
    const controller = new AbortController()
    this.active = { id, controller }
    return controller.signal
  }

  private launch(id: string, job: Promise<void>) {
    void job.catch(() => {
      this.sink(this.event(id, 'fatal', 'state', '无法保存分析进度，请检查本地存储。'))
    }).finally(() => {
      if (this.active?.id === id) this.active = undefined
    })
  }

  async start(path: string) {
    const id = randomUUID()
    const signal = this.reserve(id)
    try {
      const dump = await this.engine.inspectDump(path)
      const session = await this.store.create(id, dump)
      this.launch(id, this.runLocal(session, signal))
      return session
    } catch (error) {
      this.active = undefined
      throw error
    }
  }

  async cancel(id: string) {
    if (this.active?.id !== id) return
    this.active.controller.abort()
    this.engine.cancel(id)
    const session = await this.store.get(id)
    if (!session || ['completed_ai', 'completed_local', 'failed', 'cancelled'].includes(session.state)) return
    if (session.report && ['cloud_analyzing', 'verifying'].includes(session.state)) {
      if (session.report.source === 'kimi') await this.transition(id, 'completed_ai', '已取消复核，保留上次复核结果')
      else await this.transition(id, 'completed_local', '已取消复核，保留本地报告')
    } else await this.transition(id, 'cancelled', '分析已取消')
  }

  stop() {
    if (this.active) {
      this.active.controller.abort()
      this.engine.cancel(this.active.id)
    }
    this.consent.clear()
  }

  async remove(id: string) {
    if (id === EXAMPLE_ID || this.active?.id === id) throw new Error('当前记录不能删除')
    this.consent.clear()
    await this.store.delete(id)
  }

  async getCloudPreview(id: string, ids?: string[], mode: ReviewMode = 'single') {
    const session = id === EXAMPLE_ID ? createExample() : await this.requireReviewable(id)
    const settings = await this.providers.getSettings()
    const provider = settings.selectedProviderId
    const key = id === EXAMPLE_ID ? null : await this.providers.getKey(provider)
    // 重选时沿用上次授权范围。每次确认仍需新的预览，旧模型输出不会成为新证据。
    const selected = ids ?? session.report?.review?.allowedIds
    return this.consent.preview({ sessionId: id, settings, key }, this.providers.getModel(provider), session.evidence, selected, mode)
  }

  discardPreview(previewId: string) { this.consent.clear(previewId) }

  async confirmCloud(id: string, previewId: string) {
    if (id === EXAMPLE_ID) throw new Error('合成示例不发送到云端')
    const signal = this.reserve(id)
    try {
      const session = await this.requireReviewable(id)
      const settings = await this.providers.getSettings()
      const key = await this.providers.getKey(settings.selectedProviderId)
      const approved = this.consent.consume({ sessionId: id, settings, key }, previewId)
      signal.throwIfAborted()
      await this.transition(id, 'cloud_analyzing', approved.scope ? '开始多轮复核' : '开始单次复核')
      this.launch(id, this.runCloud(localReport(session)!, approved, signal, session.report?.source === 'kimi'))
    } catch (error) {
      this.active = undefined
      throw error
    }
  }

  async declineCloud(id: string) {
    const session = await this.requireReviewable(id)
    if (session.state !== 'awaiting_cloud_consent' || this.active?.id === id) throw new Error('当前状态不能跳过复核')
    this.consent.clear()
    await this.transition(id, 'completed_local', '已保留本地报告')
  }

  private async requireReviewable(id: string) {
    const session = await this.store.get(id)
    const repeat = session?.state === 'completed_ai' && session.report?.source === 'kimi' &&
      session.localAssessment && session.report.review
    if (!session?.report || (!repeat && !['awaiting_cloud_consent', 'completed_local'].includes(session.state))) {
      throw new Error('当前会话没有可复核的本地报告')
    }
    if (session.report.synthetic) throw new Error('合成示例不发送到云端')
    return session
  }

  private async runLocal(session: SessionSummary, signal: AbortSignal) {
    const { id, dump } = session
    const evidence: Evidence[] = []
    try {
      await this.transition(id, 'local_scanning', '开始本地只读分析')
      const settings = await this.providers.getSettings()
      signal.throwIfAborted()
      const verified = await this.engine.run(id, dump, this.symbolCache, async event => {
        signal.throwIfAborted()
        await this.nativeEvent(id, event, evidence)
      }, settings.symbolServerEnabled)
      signal.throwIfAborted()
      if (!evidence.some(item => ['stack', 'bugcheck', 'diagnostic'].includes(item.category) && canShare(item))) {
        throw new Error('未取得有效的调试输出，请检查转储与引擎是否完整。')
      }
      const clean = redactEvidence(evidence)
      const report = buildLocalReport(id, { ...dump, ...verified }, clean)
      signal.throwIfAborted()
      await this.transition(id, 'awaiting_cloud_consent', '本地分析完成，可导出报告或选择云端复核', report)
    } catch (error) {
      if (signal.aborted) return
      await this.transition(id, 'failed', redactText(errorMessage(error)))
    }
  }

  private async runCloud(local: ReportV1, approved: Review, signal: AbortSignal, repeat: boolean) {
    const id = local.sessionId
    const abort = AbortSignal.any([signal, AbortSignal.timeout(300_000)])
    const onRound = async (step: ReviewRound) => {
      const action = step.tool === 'initial' ? '首轮读取' : step.tool === 'trace_reference'
        ? '追踪 ' + step.reference : '按编号补查'
      const list = step.addedIds.map(e => e.slice(3).replace(/^0(?=\d\d)/, '')).join('、')
      const message = '第 ' + step.round + ' 轮 · ' + action + (list ? ' · 证据 ' + list : ' · 未命中新证据')
      await this.emit({ ...this.event(id, 'review.round', 'kimi', message), round: step })
    }
    try {
      abort.throwIfAborted()
      const preset = this.providers.getPreset(approved.providerId)
      const run = async () => {
        if (approved.scope) {
          const client = this.client
          if (!client.completeJson) throw new ReviewStopped('当前服务不支持多轮复核')
          const complete = client.completeJson.bind(client)
          const result = await runAgentLoop({
            scope: approved.scope, initialBody: approved.body, signal: abort, onRound,
            decide: body => complete({ preset, key: approved.key, body, signal: abort })
          })
          if (!result.usage) throw new ReviewStopped('复核缺少模型信息')
          return { ...result, usage: result.usage }
        }
        const step: ReviewRound = { round: 1, tool: 'initial', addedIds: approved.selectedIds }
        await onRound(step)
        abort.throwIfAborted()
        const result = await this.client.analyze({ preset, key: approved.key, body: approved.body, signal: abort })
        const trace: ReviewTrace = { mode: 'single', allowedIds: approved.selectedIds, rounds: [step], stop: 'finished' }
        return { ...result, trace }
      }
      const { analysis, usage, trace } = await run()
      abort.throwIfAborted()
      await this.transition(id, 'verifying', '核对报告格式与实际读取的证据编号')
      const report = mergeKimiAnalysis(local, analysis, usage, trace.rounds.flatMap(step => step.addedIds))
      report.review = trace
      abort.throwIfAborted()
      await this.transition(id, 'completed_ai', '已完成复核，引用编号已检查', report)
    } catch (error) {
      if (signal.aborted) return
      const message = errorMessage(error)
      const reason = error instanceof ReviewStopped ? error.message
        : /不存在的证据/.test(message) ? '引用超出所选证据范围'
        : error instanceof Error && error.name === 'TimeoutError' ? '请求超时'
        : message.match(/HTTP \d{3}/)?.[0] ?? '请求失败或报告格式不完整'
      const kept = repeat ? '已保留上次复核结果' : '已保留本地报告'
      await this.emit(this.event(id, 'warning', 'kimi', '复核未完成，' + kept + '。' + reason))
      if (!signal.aborted) await this.transition(id, repeat ? 'completed_ai' : 'completed_local', kept)
    }
  }

  private async nativeEvent(id: string, event: NativeEvent, evidence: Evidence[]) {
    if (event.type === 'fatal') throw new Error(event.message ?? '引擎未能加载转储')
    if (event.type === 'metadata') return
    const title = event.message || '调试输出'
    let evidenceId: string | undefined
    if (event.type === 'command.output') {
      evidenceId = 'ev-' + String(evidence.length + 1).padStart(3, '0')
      const category = event.category ?? 'diagnostic'
      const command = event.command?.startsWith('.extpath') ? '.extpath' : event.command
      evidence.push({
        id: evidenceId, category, title, command, content: event.output ?? '', redactedContent: '',
        shareByDefault: !commandFailed(event.output ?? '') && (
          ['bugcheck', 'stack'].includes(category) || command === '!analyze -v'
        ),
        createdAt: nowIso()
      })
    }
    // 时间线保留检索入口，不重复写入原始命令文本。
    await this.emit({ ...this.event(id, event.type, event.phase ?? 'engine', redactText(title)), evidenceId })
  }

  private event(sessionId: string, type: AnalysisEvent['type'], phase: string, message: string): AnalysisEvent {
    return { id: randomUUID(), sessionId, type, phase, message, timestamp: nowIso() }
  }

  private async transition(id: string, state: AnalysisState, message: string, report?: ReportV1) {
    const event = { ...this.event(id, 'state.changed', 'state', message), detail: state }
    await this.store.transition(id, state, event, report)
    this.sink(event)
  }

  private async emit(event: AnalysisEvent) {
    await this.store.appendEvent(event.sessionId, event)
    this.sink(event)
  }
}
