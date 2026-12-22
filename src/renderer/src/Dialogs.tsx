import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  Check, CloudUpload, Database, FileCode2, FileDown, Globe2, KeyRound, LoaderCircle,
  LockKeyhole, RotateCw, ShieldCheck, Trash2, X
} from 'lucide-react'
import type { AppSettings, CloudPreview, ProviderPublicState, SessionSummary } from '../../shared/contracts'
import { api, describeError, sizeOf } from './ui'

type Modal = { close: () => void }

export function Dialog({ title, close, children, className = '', busy = false }: Modal & {
  title: string; children: ReactNode; className?: string; busy?: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const modal = ref.current!
    modal.showModal()
    return () => modal.close()
  }, [])
  return <dialog ref={ref} className={className} aria-labelledby="dialog-title"
    onCancel={event => { event.preventDefault(); if (!busy) close() }}>
    <header className="modal-head">
      <h2 id="dialog-title">{title}</h2>
      <button className="icon" aria-label="关闭" onClick={close} disabled={busy}><X/></button>
    </header>
    {children}
  </dialog>
}

export function ExportDialog({ close, onSave, synthetic }: Modal & {
  onSave: (format: 'html' | 'json') => void; synthetic: boolean
}) {
  return <Dialog title="导出报告" close={close}>
    <div className="modal-copy">
      <p>{synthetic && '当前内容为合成示例。'}两种格式都包含脱敏后的全部调试证据。请复查模块名和业务上下文，再交给他人。</p>
      <button className="choice" data-export="html" onClick={() => onSave('html')}>
        <FileDown/><span><b>HTML 报告</b><small>浏览器离线阅读，点击编号跳到证据</small></span></button>
      <button className="choice" data-export="json" onClick={() => onSave('json')}>
        <FileCode2/><span><b>JSON 数据</b><small>保留结构化字段，便于对比和统计</small></span></button>
    </div>
  </Dialog>
}

type SettingsProps = Modal & {
  initial: AppSettings
  providers: ProviderPublicState[]
  update: (settings: AppSettings, providers: ProviderPublicState[]) => void
  analyzing: boolean
}
export function SettingsDialog({ initial, providers, update, close, analyzing }: SettingsProps) {
  const [form, setForm] = useState(initial)
  const [key, setKey] = useState('')
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [confirm, setConfirm] = useState<'cache' | 'key'>()
  const preset = providers.find(p => p.id === form.selectedProviderId)!
  const reset = () => { setConfirm(undefined); setError(''); setNotice('') }
  async function run(job: () => Promise<void>) {
    reset()
    setBusy(true)
    try { await job() }
    catch (e) { setError(describeError(e)) }
    finally { setBusy(false) }
  }
  async function save() {
    if (!Number.isInteger(form.maxCompletionTokens) || form.maxCompletionTokens < 4096 || form.maxCompletionTokens > 131072) {
      throw new Error('最大输出应为 4096 至 131072 之间的整数')
    }
    if (key.trim()) update(initial, await api.saveProviderKey(preset.id, key))
    const result = await api.saveSettings(form)
    update(result, await api.getProviders())
    close()
  }
  async function test() {
    const result = await api.testProvider(preset.id, key.trim() || undefined)
    if (result.ok) { update(initial, await api.getProviders()); setNotice(result.message) }
    else setError(result.message)
  }
  async function remove() {
    if (confirm === 'cache') {
      await api.clearSymbolCache()
      setNotice('已清空本地符号缓存')
    } else {
      update(initial, await api.deleteProviderKey(preset.id))
      setKey('')
      setNotice('已删除所选服务的密钥')
    }
  }
  return <Dialog title="分析设置" close={close} className="settings" busy={busy}>
    <div className="modal-copy scroll">
      <fieldset disabled={busy}>
        <legend><Database/>调试符号</legend>
        <label className="option"><input type="checkbox" checked={form.symbolServerEnabled}
          onChange={event => setForm({ ...form, symbolServerEnabled: event.target.checked })}/>
          使用 Microsoft 公共符号服务器</label>
        <p>默认只读本机缓存。开启后，调试引擎会按需联网请求模块对应的符号文件。</p>
        <button className="link" disabled={analyzing} onClick={() => { reset(); setConfirm('cache') }}>
          <Trash2/>清空符号缓存</button>
      </fieldset>
      <fieldset disabled={busy}>
        <legend><Globe2/>云端复核</legend>
        <p>保存设置不会自动发送报告。每次复核都要单独预览并确认。</p>
        <label className="control">服务
          <select value={preset.id} onChange={e => {
            reset()
            setKey('')
            setForm({ ...form, selectedProviderId: providers.find(p => p.id === e.target.value)!.id })
          }}>
            {providers.map(p => <option key={p.id} value={p.id}>{p.name}{p.configured ? ' · 已配置' : ''}</option>)}
          </select>
        </label>
        <div className="endpoint"><code>{preset.baseUrl}</code><code>{preset.defaultModel}</code></div>
        <label className="control">API Key
          <input type="password" autoComplete="off" spellCheck={false} maxLength={512}
            placeholder={preset.configured ? '已配置，留空保留原密钥' : '可选，本地分析无需密钥'}
            value={key} onChange={e => { reset(); setKey(e.target.value) }}/></label>
        <div className="key-actions">
          <span><LockKeyhole/>由 Windows 在本机加密保存</span>
          {preset.configured && <button className="link danger" onClick={() => { reset(); setConfirm('key') }}>移除</button>}
          <button className="link" disabled={!key.trim() && !preset.configured} onClick={() => run(test)}>
            <KeyRound/>测试连接</button>
        </div>
        <div className="settings-pair">
          <label className="control">推理强度
            <select value={form.reasoningEffort} onChange={e => setForm({
              ...form, reasoningEffort: e.target.value as AppSettings['reasoningEffort']
            })}>
              <option value="low">低</option><option value="high">高</option><option value="max">最高</option>
            </select>
          </label>
          <label className="control">最大输出（tokens）
            <input type="number" min={4096} max={131072} value={form.maxCompletionTokens || ''}
              onChange={e => setForm({ ...form, maxCompletionTokens: Number(e.target.value) })}/>
          </label>
        </div>
      </fieldset>
    </div>
    {(error || notice) && <p className={'inline-feedback ' + (error ? 'warning' : 'good')} role="status">{error || notice}</p>}
    <footer className="modal-actions">
      {confirm ? <>
        <span>{confirm === 'cache' ? '确认清空缓存？下次可能需要重新下载。' : '确认删除此服务的密钥？'}</span>
        <button className="secondary" onClick={reset}>返回</button>
        <button className="destructive" onClick={() => run(remove)}>确认</button>
      </> : <>
        <button className="secondary" disabled={busy} onClick={close}>取消</button>
        <button className="primary" disabled={busy} data-action="save-settings" onClick={() => run(save)}>
          {busy ? <LoaderCircle className="spin"/> : <Check/>}保存设置</button>
      </>}
    </footer>
  </Dialog>
}

export function ReviewDialog({ session, providers, close, sent }: Modal & {
  session: SessionSummary; providers: ProviderPublicState[]; sent: () => void
}) {
  const [preview, setPreview] = useState<CloudPreview>()
  const [ids, setIds] = useState<string[]>([])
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
  const valid = !!preview && !error && !loading && ids.length > 0 && !expired
  const request = valid ? JSON.stringify(preview.request, null, 2) : ''
  async function refresh(next?: string[]) {
    revoke()
    const ticket = ++serial.current
    setError('')
    setLoading(true)
    if (next) setIds(next)
    try {
      if (next?.length === 0) return
      const data = await api.getCloudPreview(session.id, next)
      if (ticket === serial.current) {
        ticketId.current = data.previewId
        setPreview(data)
        setIds(data.selectedIds)
        setExpired(false)
      } else await api.discardPreview(data.previewId)
    } catch (e) { if (ticket === serial.current) setError(describeError(e)) }
    finally { if (ticket === serial.current) setLoading(false) }
  }
  useEffect(() => {
    void refresh()
    return () => { serial.current++; revoke() }
  }, [session.id])
  useEffect(() => {
    if (!preview) return
    const timer = window.setTimeout(() => { revoke(); setExpired(true) }, Math.max(0, preview.expiresAt - Date.now()))
    return () => window.clearTimeout(timer)
  }, [preview])
  async function confirm() {
    if (!valid || !preview.canSend || synthetic) return
    setSending(true)
    try { await api.confirmCloudAnalysis(session.id, preview.previewId); sent() }
    catch (e) { setError(describeError(e)); setSending(false) }
  }
  return <Dialog title="复核前预览" close={close} className="review" busy={sending}>
    <div className="review-meta">
      <span><ShieldCheck/>{synthetic ? '合成示例，仅供预览' : '仅发送勾选的脱敏文本和分析要求'}</span>
      {preview && <span title={preset?.baseUrl}>{preset?.name} · <code>{preview.model}</code></span>}
    </div>
    <div className="review-grid">
      <section className="choose">
        <h3>选择证据 <small>{ids.length} / {preview?.evidence.length ?? 0}</small></h3>
        <div className="scroll">
          {preview?.evidence.map(item => <label className="option" key={item.id}>
            <input type="checkbox" checked={ids.includes(item.id)} disabled={loading || sending} data-select={item.id}
              onChange={e => refresh(e.target.checked ? [...ids, item.id] : ids.filter(id => id !== item.id))}/>
            {item.title}</label>)}
        </div>
      </section>
      <section className="preview">
        <div className="preview-tabs">
          <button aria-pressed={!json} onClick={() => setJson(false)}>脱敏文本</button>
          <button aria-pressed={json} data-action="request" onClick={() => setJson(true)}>请求 JSON</button>
          {valid && <small>{sizeOf(new TextEncoder().encode(JSON.stringify(preview.request)).length)}</small>}
        </div>
        <div className="scroll" key={json ? 'request' : 'summary'} aria-live="polite">
          {loading ? <p className="dim">正在生成预览…</p> : error || expired ?
            <p className="warning">{error || '预览已过期，请重新生成。'}
              <button className="link" onClick={() => refresh(ids.length ? ids : undefined)}><RotateCw/>重新生成</button></p>
          : !valid ? <p className="dim">请至少选择一条证据。请求上限为 512 KiB。</p>
          : json ? <pre data-request>{request}</pre> : preview.evidence.filter(item => ids.includes(item.id))
            .map(item => <article key={item.id}><h4><code>{item.id}</code>{item.title}</h4><pre>{item.redactedContent}</pre></article>)}
        </div>
      </section>
    </div>
    <p className="review-notice">请核对模块名、项目代号和上下文。不会发送转储文件，服务商仍可看到选中的文本。</p>
    <footer className="modal-actions">
      <span>{synthetic ? '示例不能发送' : preset && !preset.configured ? '请先在设置中配置 API Key' : '确认后将向所选服务发起一次请求'}</span>
      <button className="secondary" disabled={sending} onClick={close}>返回</button>
      <button className="primary" data-action="send" disabled={!valid || !preview?.canSend || sending || synthetic}
        onClick={confirm}><CloudUpload/>确认发送</button>
    </footer>
  </Dialog>
}
