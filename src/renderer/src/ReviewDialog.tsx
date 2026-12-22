import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, CloudUpload, KeyRound, LoaderCircle, Play, RotateCw, ShieldCheck, Workflow } from 'lucide-react'
import type { CloudPreview, ProviderPublicState, Rehearsal, ReviewMode, SessionSummary } from '../../shared/contracts'
import { api, describeError, seq, sizeOf } from './ui'
import { Dialog } from './Dialogs'
import { Trace } from './ReviewTrace'

type Draft = { mode: ReviewMode; ids: string[] }
type Props = {
  session: SessionSummary
  providers: ProviderPublicState[]
  close: () => void
  sent: () => void
  draft?: Draft
  configure: (draft: Draft) => void
}

export function ReviewDialog({ session, providers, close, sent, draft, configure }: Props) {
  const [preview, setPreview] = useState<CloudPreview>()
  const [replay, setReplay] = useState<Rehearsal>()
  const [focusId, setFocusId] = useState('')
  const focus = session.evidence.find(e => e.id === focusId)
  const [mode, setMode] = useState<ReviewMode>(draft?.mode ?? session.report?.review?.mode ?? 'loop')
  const [ids, setIds] = useState<string[]>(draft?.ids ?? [])
  const [loading, setLoading] = useState(true)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  const [expired, setExpired] = useState(false)
  const [json, setJson] = useState(false)
  const serial = useRef(0)
  const ticketId = useRef<string | undefined>(undefined)
  function revoke() {
    const id = ticketId.current
    ticketId.current = undefined
    if (id) void api.discardPreview(id).catch(() => undefined)
  }
  const synthetic = !!session.report?.synthetic
  const preset = providers.find(p => p.id === preview?.providerId)
  const valid = !!preview && mode === preview.mode && !error && !loading && ids.length > 0 && !expired
  const request = valid ? JSON.stringify(preview.request, null, 2) : ''
  const rounds = valid ? preview.maxRounds : 0
  const isLoop = mode === 'loop'
  const hidden = session.evidence.length - (preview?.evidence.length ?? 0)
  async function refresh(next?: string[], selectedMode = mode) {
    revoke()
    const ticket = ++serial.current
    setMode(selectedMode)
    setError('')
    setLoading(true)
    setExpired(false)
    setReplay(undefined)
    setFocusId('')
    if (next) setIds(next)
    try {
      if (next?.length === 0) return
      const data = await api.getCloudPreview(session.id, next, selectedMode)
      if (ticket === serial.current) {
        ticketId.current = data.previewId
        setPreview(data)
        setIds(data.selectedIds)
      } else await api.discardPreview(data.previewId)
    } catch (e) { if (ticket === serial.current) setError(describeError(e)) }
    finally { if (ticket === serial.current) setLoading(false) }
  }
  useEffect(() => {
    void refresh(draft?.ids.length ? draft.ids : undefined)
    return () => { serial.current++; revoke() }
  }, [session.id])
  useEffect(() => {
    if (!preview) return
    const timer = window.setTimeout(() => {
      if (ticketId.current === preview.previewId) { revoke(); setExpired(true) }
    }, Math.max(0, preview.expiresAt - Date.now()))
    return () => window.clearTimeout(timer)
  }, [preview])
  async function confirm() {
    if (!valid || !preview.canSend || synthetic || sending) return
    setSending(true)
    try { await api.confirmCloudAnalysis(session.id, preview.previewId); sent() }
    catch (e) { setError(describeError(e)); setSending(false) }
  }
  async function rehearse() {
    if (!valid || !synthetic || !isLoop || sending) return
    setSending(true)
    try {
      const data = await api.rehearseExample(ids)
      setReplay(data)
      setFocusId(data.trace.rounds.find(step => step.tool === 'trace_reference')?.addedIds[0] ?? data.trace.rounds[0]!.addedIds[0]!)
    }
    catch (e) { setError(describeError(e)) }
    finally { setSending(false) }
  }
  const missingKey = !synthetic && !preview?.canSend && preset && !preset.configured
  const repeating = session.report?.source === 'kimi'
  const cited = new Set((session.localAssessment ?? session.report)?.rootCause.evidenceIds)
  const excluded = preview?.evidence.filter(item => cited.has(item.id) && !ids.includes(item.id)) ?? []
  return <Dialog title={replay ? '离线演练结果' : synthetic ? '复核演练' : '确认复核范围'}
    close={close} className="review" busy={sending}>
    {replay ? <>
      <div className="review-meta"><span><Workflow/>Agent Loop · 内置规则模拟模型决策，本次没有联网</span></div>
      <div className="replay scroll" data-replay>
        <Trace trace={replay.trace} items={session.evidence} pick={setFocusId} open/>
        <section>
          <span className="overline">演练结论</span>
          <h3>{replay.analysis.rootCause.title}</h3>
          <p>{replay.analysis.summary}</p>
          <p>{replay.analysis.rootCause.explanation}</p>
          <div className="replay-next"><b>下一步</b> {replay.analysis.remediation[0]}</div>
          {focus && <div className="replay-record" aria-live="polite">
            <h4><code>{seq(focus.id)}</code>{focus.title}<small>{focus.command}</small></h4>
            <pre className="scroll">{focus.redactedContent}</pre>
          </div>}
        </section>
      </div>
      <footer className="modal-actions">
        <span>换一组证据，观察查证过程怎样变化。</span>
        <button className="secondary" data-action="again" onClick={() => refresh(ids)}><ArrowLeft/>更改证据</button>
        <button className="primary" onClick={close}>回到报告<ArrowRight/></button>
      </footer>
    </> : <>
      <div className="review-meta">
        <div className="switcher" role="group" aria-label="复核模式">
          <button data-mode="loop" aria-pressed={isLoop} disabled={loading || sending}
            onClick={() => !isLoop && refresh(ids, 'loop')}><Workflow/>多轮复核</button>
          <button data-mode="single" aria-pressed={!isLoop} disabled={loading || sending}
            onClick={() => isLoop && refresh(ids, 'single')}>单次复核</button>
        </div>
        {synthetic ? <span><ShieldCheck/>合成示例 · 不联网</span>
          : preview && <span title={preset?.baseUrl}>{preset?.name} · <code>{preview.model}</code></span>}
      </div>
      <div className="scope-hint">
        {isLoop ? <><strong>Agent Loop</strong> 先读{valid ? ' ' + preview.initialIds.map(seq).join('、') : '起始证据'}，
          再按编号或地址查证。{synthetic ? '演练使用内置规则。' : '首轮包含勾选目录，后续请求会重发已读内容。'}
          {valid && <b>最多 {rounds} 轮</b>}</>
          : '一次提交所有勾选的脱敏内容，收到报告后核对引用。'}
      </div>
      <div className="review-grid">
        <section className="choose">
          <h3>允许读取 <small>{ids.length} / {preview?.evidence.length ?? 0}</small></h3>
          <div className="scroll">
            {preview?.evidence.map(item => <label className="option" key={item.id}>
              <input type="checkbox" checked={ids.includes(item.id)} disabled={loading || sending} data-select={item.id}
                onChange={e => refresh(e.target.checked ? [...ids, item.id] : ids.filter(id => id !== item.id))}/>
              <code>{seq(item.id)}</code><span>{item.title}</span>
              {cited.has(item.id) && !ids.includes(item.id) && <small className="relevant" title="本地判断引用了这条证据">关联</small>}
            </label>)}
            {excluded.length > 0 && <p className="selection-note related-note" role="status">
              本地判断引用了 {excluded.map(item => seq(item.id)).join('、')}。这些记录未勾选，本次复核看不到它们。
            </p>}
            {preview && hidden > 0 && <p className="selection-note">已排除 {hidden} 条空输出、失败命令或本机信息。</p>}
          </div>
        </section>
        <section className="preview">
          <div className="preview-tabs">
            <button aria-pressed={!json} onClick={() => setJson(false)}>脱敏文本</button>
            <button aria-pressed={json} data-action="request" onClick={() => setJson(true)}>{isLoop ? '首轮' : '请求'} JSON</button>
            {valid && <small>{isLoop ? '首轮 ' : ''}{sizeOf(new TextEncoder().encode(JSON.stringify(preview.request)).length)}</small>}
          </div>
          <div className="scroll" key={json ? 'request' : 'summary'} aria-busy={loading}>
            {loading ? <p className="dim">正在生成预览…</p> : error || expired ?
              <p className="warning" role="alert">{error || '预览已过期，请重新生成。'}
                <button className="link" onClick={() => refresh(ids.length ? ids : undefined)}><RotateCw/>重新生成</button></p>
            : !valid ? <p className="dim">请至少选择一条证据。每次请求上限为 512 KiB。</p>
            : json ? <pre data-request>{request}</pre> : preview.evidence.filter(item => ids.includes(item.id))
              .map(item => <article key={item.id}><h4><code>{seq(item.id)}</code>{item.title}
                {item.command && <small>{item.command}</small>}
                {isLoop && <em>{preview.initialIds.includes(item.id) ? '首轮' : '按需读取'}</em>}</h4>
                <pre>{item.redactedContent}</pre></article>)}
          </div>
        </section>
      </div>
      <p className="review-notice"><ShieldCheck/>{synthetic ? '演练不会发送内容，也不会写入历史。可取消勾选 06，对照缺少电源队列时的结果。'
        : repeating ? '成功后替换上次复核意见，保留本地判断。服务商会收到勾选目录和已读文本，请复查敏感信息。'
          : '转储不上传。请检查勾选的文本、驱动名与业务上下文。服务商会收到已读证据及勾选目录。'}</p>
      <footer className="modal-actions">
        {missingKey ? <button className="link setup" data-action="configure" onClick={() => configure({ ids, mode })}>
          <KeyRound/>去配置密钥<ArrowRight/></button>
          : <span>{synthetic ? '仅在本机演示' : valid ? (isLoop ? '最多 ' : '') + rounds + ' 次模型请求，可能产生费用' : '确认后才会发起请求'}</span>}
        <button className="secondary" disabled={sending} onClick={close}>返回</button>
        {synthetic && isLoop && <button className="primary" disabled={!valid || sending} data-action="rehearse"
          onClick={rehearse}><Play/>运行离线演练</button>}
        {(!synthetic || !isLoop) && <button className="primary" data-action="send"
          disabled={!valid || !preview?.canSend || sending || synthetic} onClick={confirm}>
          {sending ? <LoaderCircle className="spin"/> : <CloudUpload/>}{synthetic ? '示例不能发送' : '确认发送'}</button>}
      </footer>
    </>}
  </Dialog>
}
