import { randomUUID } from 'node:crypto'
import { EXAMPLE_ID } from '../shared/constants'
import type { AnalysisEvent, AnalysisState, Evidence, NativeEvent, ReportV1, SessionSummary } from '../shared/contracts'
import { ReviewConsent } from './consent'
import { createExample } from './example'
import { KimiClient } from './kimi-client'
import type { NativeRunner } from './native-runner'
import type { ProviderService } from './provider-service'
import { canShare, redactEvidence, redactText } from './redaction'
import { buildLocalReport, mergeKimiAnalysis } from './report'
import type { SessionStore } from './session-store'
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
    private readonly client: Pick<KimiClient, 'analyze'> = new KimiClient()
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
      await this.transition(id, 'completed_local', '已取消复核，保留本地报告')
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

  async getCloudPreview(id: string, ids?: string[]) {
    const session = id === EXAMPLE_ID ? createExample() : await this.requireReviewable(id)
    const settings = await this.providers.getSettings()
    const provider = settings.selectedProviderId
    const key = id === EXAMPLE_ID ? null : await this.providers.getKey(provider)
    return this.consent.preview({ sessionId: id, settings, key }, this.providers.getModel(provider), session.evidence, ids)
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
      await this.transition(id, 'cloud_analyzing', '正在复核已确认的脱敏证据')
      this.launch(id, this.runCloud(session.report!, approved, signal))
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
    if (!session?.report || !['awaiting_cloud_consent', 'completed_local'].includes(session.state)) {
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

  private async runCloud(local: ReportV1, approved: Review, signal: AbortSignal) {
    const id = local.sessionId
    try {
      signal.throwIfAborted()
      const result = await this.client.analyze({
        preset: this.providers.getPreset(approved.providerId), key: approved.key,
        body: approved.body, signal
      })
      signal.throwIfAborted()
      await this.transition(id, 'verifying', '核对报告格式和本次发送的证据编号')
      const report = mergeKimiAnalysis(local, result.analysis, result.usage, approved.selectedIds)
      signal.throwIfAborted()
      await this.transition(id, 'completed_ai', '已完成复核，引用编号已检查', report)
    } catch (error) {
      if (signal.aborted) return
      const message = errorMessage(error)
      const reason = /不存在的证据/.test(message) ? '引用超出所选证据范围'
        : error instanceof Error && error.name === 'TimeoutError' ? '请求超时'
        : message.match(/HTTP \d{3}/)?.[0] ?? '请求失败或报告格式不完整'
      await this.emit(this.event(id, 'warning', 'kimi', '复核未完成，已保留本地报告。' + reason))
      if (!signal.aborted) await this.transition(id, 'completed_local', '已恢复本地报告')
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
        shareByDefault: !commandFailed(event.output ?? '') && (['bugcheck', 'stack'].includes(category) || command === '!analyze -v'),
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
