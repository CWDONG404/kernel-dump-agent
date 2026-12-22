import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  Check, Database, FileCode2, FileDown, Globe2, KeyRound, LoaderCircle,
  LockKeyhole, ShieldCheck, Trash2, X
} from 'lucide-react'
import type { AppSettings, ProviderPublicState, ReportV1 } from '../../shared/contracts'
import { api, describeError } from './ui'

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

export function ExportDialog({ close, onSave, report }: Modal & {
  onSave: (format: 'html' | 'json') => void; report: ReportV1
}) {
  return <Dialog title="导出报告" close={close}>
    <div className="modal-copy">
      <h3 className="scope"><ShieldCheck/>{report.synthetic ? '合成示例' : report.source === 'kimi' ? 'AI 复核' : '本地判断'} · 全部 {report.evidence.length} 条脱敏证据</h3>
      <p>两种格式均包含全部记录，与复核时勾选的范围无关。分享前请检查模块名与业务上下文。</p>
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
  resume: boolean
}
export function SettingsDialog({ initial, providers, update, close, analyzing, resume }: SettingsProps) {
  const [form, setForm] = useState(initial)
  const keyEntry = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (resume) {
      keyEntry.current?.focus()
      keyEntry.current?.scrollIntoView({ block: 'center' })
    }
  }, [resume])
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
        <p>在首页授权后，AI 联合诊断随选文件启动。手动补充证据时，仍需预览并确认发送。</p>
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
          <input ref={keyEntry} type="password" autoComplete="off" spellCheck={false} maxLength={512}
            placeholder={preset.credentialSource === 'environment' ? '使用环境变量，填写后优先用本地密钥'
              : preset.configured ? '已配置，留空保留原密钥' : '可选，本地分析无需密钥'}
            value={key} onChange={e => { reset(); setKey(e.target.value) }}/></label>
        {preset.environmentAvailable && <label className="option env-option">
          <input type="checkbox" checked={form.useEnvironmentKey !== false}
            onChange={e => setForm({ ...form, useEnvironmentKey: e.target.checked })}/>
          无已存密钥时使用 KIMI_API_KEY（仅 Kimi Code）</label>}
        <div className="key-actions">
          <span><LockKeyhole/>{preset.credentialSource === 'environment' && !key.trim()
            ? '环境变量不会复制到设置文件' : '手动输入的密钥由 Windows 在本机加密保存'}</span>
          {preset.credentialSource === 'local' && <button className="link danger" onClick={() => { reset(); setConfirm('key') }}>移除</button>}
          <button className="link" disabled={!key.trim() && (!preset.configured || (preset.credentialSource === 'environment' && form.useEnvironmentKey === false))} onClick={() => run(test)}>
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
          <label className="control">每轮输出上限（tokens）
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
          {busy ? <LoaderCircle className="spin"/> : <Check/>}{resume ? '保存并返回复核' : '保存设置'}</button>
      </>}
    </footer>
  </Dialog>
}
