import { createHash, randomUUID } from 'node:crypto'
import { EXAMPLE_ID } from '../shared/constants'
import type { AnalysisEvent, AnalysisState, AppSettings, Evidence, ProviderId, NativeEvent, ReportV1, ReviewMode, ReviewRound, ReviewTrace, SessionSummary } from '../shared/contracts'
import { ReviewStopped, runAgentLoop } from './agent-loop'
import { JointStopped, jointPlan, runJoint } from './joint-diagnosis'
import { ReviewConsent } from './consent'
import { createExample } from './example'
import { KimiClient } from './kimi-client'
import type { NativeRunner } from './native-runner'
import type { ProviderService } from './provider-service'
import { canShare, redactEvidence, redactText } from './redaction'
import { buildLocalReport, mergeKimiAnalysis } from './report'
import type { SessionStore } from './session-store'
import { localReport, withBrief } from './session-view'
import { readSavedReport } from './saved-report'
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

  // 新文件授权仅在当前窗口存活。对一份历史记录的同意只绑定到该次请求。
  private once?: { id: string; binding: string; sessionId: string }
  private grant?: { id: string; binding: string }

  private authorized(id:string, sessionId:string) {
    if (this.once?.sessionId===sessionId && this.once.id===id) return this.once
    return this.grant?.id===id ? this.grant : undefined
  }

  private bind(provider:ProviderId, key:string) {
    return createHash('sha256').update(JSON.stringify([provider,this.providers.getPreset(provider).baseUrl,this.providers.getModel(provider),key])).digest('hex')
  }

  async authorizeJoint(provider: ProviderId | null) {
    this.grant = undefined
    this.once = undefined
    if (!provider) return
    const settings = await this.providers.getSettings()
    if (settings.selectedProviderId !== provider) throw new Error('服务已变更，请重新确认。')
    const key = await this.providers.getKey(provider)
    if (!key) throw new Error('请先在分析设置中配置 Kimi。')
    this.grant = {id:randomUUID(),binding:this.bind(provider,key)}
    return this.grant.id
  }

  async start(path: string, grant?: string) {
    const id = randomUUID()
    const signal = this.reserve(id)
    try {
      if (/\.html$/i.test(path)) {
        const report=await readSavedReport(id,path)
        signal.throwIfAborted()
        await this.store.create(id,report.dump)
        await this.transition(id,'local_scanning','正在本机核对报告中的调试证据')
        await this.transition(id,'completed_local','已重新核对导出证据，未读取原始转储或请求 AI',report)
        const saved=await this.store.get(id)
        if (!saved) throw new Error('未能保存本地诊断结果')
        this.active=undefined
        return saved
      }
      const dump = await this.engine.inspectDump(path)
      const session = await this.store.create(id, dump)
      this.launch(id, this.runLocal(session, signal, grant))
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
    if (session.report?.source === 'local' && session.report.aiOutcome === 'pending') {
      await this.transition(id,'completed_local','已取消 AI 诊断，保留本地结论',{...session.report,aiOutcome:'cancelled'})
    } else if (session.report && session.state === 'local_scanning') {
      await this.transition(id, 'completed_local', '已停止补查，保留已有定位结果')
    } else if (session.report && ['cloud_analyzing', 'verifying'].includes(session.state)) {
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
    this.grant = undefined
    this.once = undefined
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
    if (session.state === 'completed_local') return
    if (session.state !== 'awaiting_cloud_consent' || this.active?.id === id) throw new Error('当前状态不能跳过复核')
    this.consent.clear()
    await this.transition(id, 'completed_local', '已保留本地报告')
  }

  private async requireReviewable(id: string) {
    const session = await this.store.get(id)
    const repeat = session?.state === 'completed_ai' && session.report?.source === 'kimi' &&
      session.localAssessment && (session.report.review || session.report.joint)
    if (!session?.report || (!repeat && !['awaiting_cloud_consent', 'completed_local'].includes(session.state))) {
      throw new Error('当前会话没有可复核的本地报告')
    }
    if (session.report.fromHtml) throw new Error('HTML 报告仅在本机重读，不发送到云端')
    if (session.report.synthetic) throw new Error('合成示例不发送到云端')
    return session
  }

  async diagnoseSaved(id: string, provider: ProviderId) {
    const signal = this.reserve(id)
    try {
      const session = await this.requireReviewable(id)
      if (session.report?.source !== 'local' || session.report.sessionId !== id) throw new Error('只能对本地记录发起匿名诊断')
      const local = withBrief(session.report, session.events)
      if (!jointPlan(local)) throw new Error('没有可核对的匿名诊断特征，请重新选择原始转储。')
      const settings = await this.providers.getSettings()
      if (provider !== settings.selectedProviderId) throw new Error('服务已变更，请重新确认。')
      const key = await this.providers.getKey(provider)
      if (!key) throw new Error('请先配置 Kimi。')
      signal.throwIfAborted()
      const token = randomUUID()
      this.once = {id:token,sessionId:id,binding:this.bind(provider,key)}
      this.consent.clear()
      this.launch(id,this.completeJoint(token,settings,local,signal).finally(()=>{
        if (this.once?.id===token) this.once=undefined
      }))
    } catch (error) {
      this.active = undefined
      throw error
    }
  }

  private async joint(grant:string, settings:AppSettings, report:ReportV1, signal:AbortSignal) {
    const provider = settings.selectedProviderId
    const preset = this.providers.getPreset(provider)
    const sessionId = report.sessionId
    const abort = AbortSignal.any([signal,AbortSignal.timeout(270_000)])
    try {
      const model = this.providers.getModel(provider)
      const result = await runJoint({
        report, settings, model, signal:abort,
        ask:async body=>{
          const [fresh,key] = await Promise.all([this.providers.getSettings(), this.providers.getKey(provider)])
          const approval = this.authorized(grant,sessionId)
          if (!approval || provider !== fresh.selectedProviderId || !key ||
              approval.binding !== this.bind(provider,key) || this.providers.getModel(provider) !== model) {
            throw new JointStopped('联合诊断的授权已失效，请重新开启')
          }
          if (!this.client.completeJson) throw new JointStopped('当前服务不支持联合诊断')
          abort.throwIfAborted()
          const answer=await this.client.completeJson({body,preset,key,signal:abort})
          abort.throwIfAborted()
          const current = this.authorized(grant,sessionId)
          const [after, afterKey] = await Promise.all([this.providers.getSettings(), this.providers.getKey(provider)])
          if (!current || after.selectedProviderId!==provider || !afterKey || current.binding !== this.bind(provider,afterKey)) {
            throw new JointStopped('联合诊断的授权已失效，请重新开启')
          }
          return answer
        },
        onStep:async (round,turn)=>{
          await this.emit(this.event(sessionId,'phase.started','joint',
            (round===1 ? 'AI 正在核对触发机制和复测条件' : 'AI 第 ' + round + ' 轮 · ' + turn.question + ' ' + turn.result)))
        }
      })
      abort.throwIfAborted()
      if (!this.authorized(grant,sessionId)) throw new JointStopped('已关闭联合诊断')
      return { result }
    } catch(error) {
      const reason = error instanceof JointStopped ? error.message :
        abort.aborted ? 'AI 诊断超时或已停止' : errorMessage(error).match(/HTTP \d{3}/)?.[0] ?? 'AI 服务暂时不可用'
      return { reason }
    }
  }

  private async completeJoint(grant:string, settings:AppSettings, local:ReportV1, signal:AbortSignal) {
    const id = local.sessionId
    if (signal.aborted) return
    await this.transition(id,'cloud_analyzing','已核对本机证据，正在分析触发原因',{...local,aiOutcome:'pending'})
    const outcome = await this.joint(grant,settings,local,signal)
    if (signal.aborted) return
    if (!outcome.result || !this.authorized(grant,id)) {
      const reason = outcome.reason ?? '已关闭联合诊断'
      await this.emit(this.event(id,'warning','joint',reason+'。已保留本机诊断结果。'))
      if (!signal.aborted) await this.transition(id,'completed_local','AI 未完成，保留本地结论',{...local,aiOutcome:'failed'})
      return
    }
    await this.transition(id,'verifying','核对 AI 判断与本机证据')
    if (signal.aborted) return
    if (!this.authorized(grant,id)) {
      await this.transition(id,'completed_local','已关闭联合诊断',{...local,aiOutcome:'cancelled'})
      return
    }
    await this.transition(id,'completed_ai','AI 已给出排查优先级和对照试验',{
      ...local,...outcome.result,source:'kimi',generatedAt:nowIso(),aiOutcome:undefined
    })
  }

  private async runLocal(session: SessionSummary, signal: AbortSignal, grant?:string) {
    const { id, dump } = session
    const evidence: Evidence[] = []
    let verified: {architecture:string;dumpClass:string} | undefined
    let local: ReportV1 | undefined
    try {
      await this.transition(id, 'local_scanning', '检查文件，读取蓝屏现场')
      const settings = await this.providers.getSettings()
      signal.throwIfAborted()
      const snapshot = ():ReportV1 => ({
        ...buildLocalReport(id,{...dump,...verified},redactEvidence(evidence)),
        aiOutcome:grant?'pending':'offline'
      })
      try {
        verified = await this.engine.run(id, dump, this.symbolCache, async event => {
          signal.throwIfAborted()
          if(event.type==='metadata' && event.architecture==='x64' && event.dumpClass?.startsWith('kernel')){
            verified={architecture:event.architecture,dumpClass:event.dumpClass}
          }
          await this.nativeEvent(id,event,evidence)
          // 先显示可验证的本地事实。首轮模型请求必须包含后续的栈和现场核验结果。
          if (!local && verified && event.type==='phase.started' && event.phase==='symbols' &&
            evidence.some(e=>e.command==='ReadBugCheckData' && canShare(e))) {
            local=snapshot()
            await this.transition(id,'local_scanning',grant?'已读到停止码，正为 AI 核对符号和调用路径':'已读到停止码，正在自动核对符号和调用路径',local)
          }
        },settings.symbolServerEnabled)
      } catch(error) {
        signal.throwIfAborted()
        // 仅保留经 DbgEng 确认架构且已取得有效停止码的会话。损坏文件或未知架构不能伪造完成。
        if (!verified || !evidence.some(e=>e.command==='ReadBugCheckData' && canShare(e)) ||
            snapshot().bugcheck.code==='unknown') throw error
        await this.emit(this.event(id,'warning','engine','部分调试信息读取中断，已保留取得的现场证据。'))
      }
      signal.throwIfAborted()
      if (!evidence.some(item=>['stack','bugcheck','diagnostic'].includes(item.category) && canShare(item))) {
        throw new Error('未读到蓝屏记录。请确认文件来自 Windows x64 内核，并且已复制完整。')
      }
      local = snapshot()
      if (!grant || !jointPlan(local)) {
        if (grant) local.aiOutcome='unavailable'
        await this.transition(id,'completed_local',grant?'无可用的匿名诊断特征，未调用 AI':'仅本机诊断，本次未开启 AI',local)
        return
      }
      await this.completeJoint(grant,settings,local,signal)
    } catch (error) {
      if (signal.aborted) return
      if(local && local.bugcheck.code!=='unknown'){
        await this.emit(this.event(id,'warning','joint','补充诊断未完成，已保留本机结果。'))
        if(!signal.aborted)await this.transition(id,'completed_local','已保留本机结果',{...local,aiOutcome:grant?'failed':'offline'})
      }else await this.transition(id,'failed',redactText(errorMessage(error)))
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
          ['bugcheck', 'stack'].includes(category) || command === '!analyze -v' || command === 'FaultContext'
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
