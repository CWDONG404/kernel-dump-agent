import { useEffect, useRef, useState } from 'react'
import {
  CloudDownload,
  Cpu,
  FileKey2,
  FileLock2,
  FileText,
  Fingerprint,
  HardDriveDownload,
  LockKeyhole,
  Save,
  Settings2,
  ShieldCheck,
  Sparkles,
  Unplug,
  X
} from 'lucide-react'
import {
  MODEL_PRESETS,
  MODEL_PROVIDERS,
  type ModelCapabilities,
  type ModelMode,
  type ModelProfile,
  type ModelProvider,
  type ModelSettings
} from '../../shared/v2/model'
import { formatSize, projectionVersion } from '../../shared/v2/case'
import { Button, Empty, Field, Hint, Note, Refs, Surface, Switch, cn, stamp, useUI } from './common'

const tabs = {
  model: { name: '模型与密钥', icon: Sparkles },
  runtime: { name: '调试环境', icon: Cpu },
  privacy: { name: '隐私与授权', icon: ShieldCheck }
}
type Tab = keyof typeof tabs
const keyLabel = { memory: '仅本次进程', encrypted: 'Windows 用户加密', locked: '凭据已锁定', none: '未设置' }
export const modelModeLabel: Record<ModelMode, string> = {
  tools: '函数调用',
  structured: '结构化输出',
  json: 'JSON 模式',
  prompt: '提示词约束',
  text: '文本'
}
const protocolLabel = { chat: 'Chat Completions', responses: 'Responses', ollama: 'Ollama 原生' }
const probeLabel = { connection: '连接', tools: '函数调用', structured: '结构化输出', json: 'JSON 模式' }
type Probe = { configId: string; stage: 'pending' | 'failed' | 'finished' }

// 到期时即使案件没有新事件，也要刷新额度提示。实际授权仍由主进程逐次判断。
export function useGrantWindow(expires?: string) {
  const [, tick] = useState(0)
  const end = expires ? Date.parse(expires) : 0
  const valid = end > Date.now()
  useEffect(() => {
    if (!valid) return
    const timer = setTimeout(() => tick((n) => n + 1), Math.max(1, end - Date.now() + 1))
    return () => clearTimeout(timer)
  }, [valid, end])
  return valid
}

function ProbeResults({ caps }: { caps: ModelCapabilities }) {
  return (
    <div className="probe-results">
      <div className="setting-title">
        <b>{protocolLabel[caps.protocol]}</b>
        <small>{stamp(caps.testedAt)}</small>
      </div>
      <div className="inline">
        {(['tools', 'structured', 'jsonMode'] as const).map((key) => (
          <Hint key={key} tone={caps[key] ? 'ok' : 'neutral'}>
            {probeLabel[key === 'jsonMode' ? 'json' : key]} · {caps[key] ? '可用' : '未验证'}
          </Hint>
        ))}
      </div>
      <details>
        <summary>本次探测明细 · {caps.probes.length} 次请求</summary>
        {caps.probes.map((p, index) => (
          <div className="probe-entry" key={index}>
            <span>
              {index + 1}. {probeLabel[p.purpose]} · {protocolLabel[p.protocol]}
            </span>
            <span>
              {p.supported ? '通过' : '未验证'} · {p.httpStatus ? 'HTTP ' + p.httpStatus : '未收到状态码'}
            </span>
            <span>{p.usage.totalTokens === null ? '用量未知' : p.usage.totalTokens + ' tokens'}</span>
          </div>
        ))}
      </details>
    </div>
  )
}

function ModelForm({
  saved,
  probe,
  progress
}: {
  saved: ModelSettings
  probe?: Probe
  progress: (state: Probe) => void
}) {
  const { send, state } = useUI()
  const fields = useRef<HTMLDivElement>(null)
  const [profile, set] = useState<ModelProfile>({
    provider: saved.provider,
    baseUrl: saved.baseUrl,
    model: saved.model,
    timeoutMs: saved.timeoutMs,
    protocol: saved.protocol
  })
  const [secret, change] = useState('')
  const [persist, keep] = useState(false)
  const [erase, clear] = useState(false)
  const same = profile.provider === saved.provider && profile.baseUrl === saved.baseUrl
  const stored = saved.keyState !== 'none'
  const dirty =
    !same ||
    !!secret ||
    erase ||
    profile.model !== saved.model ||
    profile.timeoutMs !== saved.timeoutMs ||
    profile.protocol !== saved.protocol
  const busy = !!state.task
  const caps = saved.capabilities
  const hosted = ['openai', 'deepseek', 'kimi'].includes(profile.provider)
  const stage = probe?.configId === saved.configId ? probe.stage : undefined
  const testing = stage === 'pending'
  const failed = stage === 'failed' && !caps && !dirty
  const stateLabel = dirty
    ? '未保存'
    : testing
      ? '测试中'
      : caps
        ? '已测试'
        : failed
          ? '测试失败'
          : stage === 'finished'
            ? '测试未完成'
            : '尚未测试'
  const blocked = !profile.model.trim()
    ? '请填写模型名称'
    : !profile.baseUrl.trim()
      ? '请填写接口地址'
      : profile.timeoutMs < 1000 || profile.timeoutMs > 300000
        ? '请设置 1 至 300 秒的超时时间'
        : ''
  const guidance =
    blocked ||
    (dirty
      ? '保存后再测试'
      : saved.keyState === 'locked'
        ? '请重新填写密钥'
        : hosted && !stored
          ? '请先填写并保存密钥'
          : '')
  async function testModel() {
    const configId = saved.configId
    progress({ configId, stage: 'pending' })
    const result = await send({ op: 'probe' })
    progress({ configId, stage: result.ok ? 'finished' : 'failed' })
    if (fields.current) fields.current.scrollTop = 0
  }
  function preset(provider: ModelProvider) {
    const { model, baseUrl } = MODEL_PRESETS[provider]
    set(
      provider === 'ollama'
        ? { ...profile, provider, model, baseUrl: new URL(baseUrl).origin, protocol: 'ollama' }
        : { ...profile, provider, model, baseUrl, protocol: 'auto' }
    )
    change('')
    keep(false)
    clear(false)
  }
  function selectProtocol(protocol: ModelProfile['protocol']) {
    let baseUrl = profile.baseUrl
    if (
      profile.provider === 'ollama' &&
      /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/v1)?\/?$/i.test(baseUrl)
    ) {
      const origin = baseUrl.replace(/(?:\/v1)?\/?$/i, '')
      baseUrl = origin + (protocol === 'ollama' ? '' : '/v1')
    }
    if (baseUrl !== profile.baseUrl) {
      change('')
      keep(false)
      clear(false)
    }
    set({ ...profile, baseUrl, protocol })
  }
  const changing = stored && !same
  async function save() {
    const result = await send({
      op: 'configure',
      profile: {
        ...profile,
        apiKey: secret || undefined,
        keyMode: secret ? (persist ? 'encrypted' : 'memory') : erase || changing ? 'remove' : undefined
      }
    })
    if (result.ok) {
      change('')
      clear(false)
      keep(false)
      // 规范化后若仍是同一配置，React 不会重新挂载表单。
      const normalized = await window.kda.settings().catch(() => null)
      if (normalized && normalized.configId === saved.configId)
        set({ ...profile, baseUrl: normalized.baseUrl, model: normalized.model })
    }
  }
  return (
    <>
      <div className="model-fields scroll" ref={fields}>
        <fieldset className="settings-body model-form" aria-label="模型配置" disabled={busy || testing}>
          <div className="setting-title">
            <h3>模型服务</h3>
            <span role="status" data-testid="probe-state">
              <Hint tone={failed ? 'bad' : !dirty && !testing && caps ? 'ok' : 'neutral'}>{stateLabel}</Hint>
            </span>
          </div>
          <p className="body-desc">
            {failed
              ? '请核对服务状态、接口地址、模型名称和鉴权后重试。仍可使用本机规则。'
              : '测试只发送合成问题，可能计费。验证成功后可在调查助手中选择模型，每个案件单独授权。'}
          </p>
          {caps && !dirty && !testing && <ProbeResults caps={caps} />}
          <div className="form-pair">
            <Field label="服务商">
              <select
                data-testid="provider"
                value={profile.provider}
                onChange={(e) => preset(e.target.value as ModelProvider)}
              >
                {MODEL_PROVIDERS.map((id) => (
                  <option key={id} value={id}>
                    {MODEL_PRESETS[id].label}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="模型名称">
              <input
                data-testid="model-name"
                autoComplete="off"
                spellCheck={false}
                maxLength={160}
                value={profile.model}
                placeholder="输入服务商的模型 ID"
                onChange={(e) => set({ ...profile, model: e.target.value })}
              />
            </Field>
          </div>
          <Field
            label="接口地址 · Base URL"
            desc={
              hosted
                ? '官方预设固定地址。更换服务地址请选自定义兼容接口。'
                : profile.protocol === 'ollama'
                  ? '仅填写本机服务根地址，不加 /v1。程序请求 12,288 个上下文令牌。请先确认服务不会转发到云端。'
                  : '远程仅接受 HTTPS。HTTP 仅允许本机回环地址。请勿在地址中填写密钥。'
            }
          >
            <input
              className="mono"
              data-testid="endpoint"
              autoComplete="off"
              spellCheck={false}
              value={profile.baseUrl}
              readOnly={hosted}
              maxLength={512}
              placeholder="https://…/v1"
              onChange={(e) => {
                set({ ...profile, baseUrl: e.target.value })
                change('')
                keep(false)
                clear(false)
              }}
            />
          </Field>
          <div className="form-pair">
            <Field label="请求协议">
              <select
                data-testid="model-protocol"
                value={profile.protocol}
                onChange={(e) => selectProtocol(e.target.value as ModelProfile['protocol'])}
              >
                {profile.provider === 'ollama' && <option value="ollama">Ollama 原生</option>}
                <option value="auto">{profile.provider === 'ollama' ? '自动探测兼容协议' : '自动探测'}</option>
                <option value="chat">Chat Completions</option>
                <option value="responses">Responses</option>
              </select>
            </Field>
            <Field label="单次超时（秒）">
              <input
                type="number"
                min={1}
                max={300}
                step={1}
                value={profile.timeoutMs / 1000 || ''}
                onChange={(e) => set({ ...profile, timeoutMs: Math.round(e.target.valueAsNumber * 1000) || 0 })}
              />
            </Field>
          </div>
          <Field
            label="API Key"
            desc={
              changing
                ? '服务地址已变。保存后清除原凭据，旧密钥不会发送到新地址。'
                : erase
                  ? '保存后移除此服务的密钥。'
                  : stored
                    ? '密钥状态 · ' + keyLabel[saved.keyState]
                    : hosted
                      ? '此服务需要密钥。保存配置不会自动测试连接。'
                      : '无鉴权的本机服务可以留空。'
            }
          >
            <input
              type="password"
              spellCheck={false}
              data-testid="api-key"
              autoComplete="new-password"
              maxLength={2048}
              value={secret}
              placeholder={same && stored && !erase ? '留空保留当前密钥' : '仅用于向所选接口鉴权'}
              onChange={(e) => {
                change(e.target.value)
                clear(false)
              }}
            />
          </Field>
          {secret ? (
            <Switch
              checked={persist}
              onChange={keep}
              label="使用 Windows 当前账户加密保存"
              detail="关闭后密钥只在应用进程中保留。"
            />
          ) : stored && same ? (
            <Switch checked={erase} onChange={clear} label="移除当前密钥" />
          ) : null}
        </fieldset>
      </div>
      <div className="button-row model-actions">
        <Button
          icon={Save}
          kind="solid"
          data-testid="save-model"
          disabled={!dirty || busy || testing || !!blocked}
          aria-describedby={blocked ? 'model-guidance' : undefined}
          onClick={save}
        >
          保存配置
        </Button>
        <Button
          icon={Unplug}
          data-testid="probe"
          disabled={busy || !!guidance}
          loading={testing}
          aria-describedby={guidance ? 'model-guidance' : undefined}
          onClick={testModel}
        >
          测试连接与能力
        </Button>
        {testing && busy && (
          <Button icon={X} onClick={() => send({ op: 'cancel' })}>
            停止
          </Button>
        )}
        {guidance && (
          <small id="model-guidance" role="status">
            {guidance}
          </small>
        )}
      </div>
    </>
  )
}
function Runtime() {
  const { state, send } = useUI()
  const { engine, dia, engineIssue, task } = state
  return (
    <div className="settings-body">
      <div className="setting-title">
        <h3>本机调试引擎</h3>
        <Hint tone={engine ? 'ok' : 'bad'}>{engine ? '可用' : '异常'}</Hint>
      </div>
      <p className="body-desc">Windows x64 · DbgEng · 独立只读工作进程</p>
      {engineIssue && (
        <Note tone={engine ? 'attention' : 'bad'}>
          <span style={{ overflowWrap: 'anywhere' }}>
            {engineIssue}
            {engine && (
              <>
                {' '}
                默认应用数据目录为 <code>%LOCALAPPDATA%\KernelDumpAgentV2</code>
                。若使用自定义位置，请检查对应目录。
              </>
            )}
          </span>
        </Note>
      )}
      <div className="runtime-row">
        <Cpu />
        <div>
          <b>基础分析</b>
          <p>读取停止参数、映像、已保存的异常与调用栈。结果受转储类型和保存范围限制。</p>
        </div>
        <Hint tone={engine ? 'ok' : 'bad'}>{engine ? '已就绪' : '需修复'}</Hint>
      </div>
      <div className="runtime-row">
        <FileKey2 />
        <div>
          <b>调试符号解析 · DIA</b>
          <p>用于解析 PDB、查询类型和成员。没有符号、缺页或符号未收录私有类型时，增强组件也无法恢复这些信息。</p>
        </div>
        <Hint tone={dia ? 'ok' : 'attention'}>{dia ? '已就绪' : engineIssue ? '不可用' : '可选'}</Hint>
      </div>
      {!dia && engine && !engineIssue && (
        <>
          <h3>开发者增强组件</h3>
          <p>
            仅限持有适用许可的开发者用于开发和测试。可选取原始 NuGet 包，或从微软 NuGet
            源获取固定版本。系统将核验来源包和组件摘要。
          </p>
          <Note tone="attention" icon={LockKeyhole}>
            不修改系统调试器。组件保存在当前用户的应用数据中。安装前请阅读并确认你有权使用。
          </Note>
          <div className="button-row">
            <Button
              icon={CloudDownload}
              kind="solid"
              data-testid="enhance"
              disabled={!!task}
              onClick={() => send({ op: 'enhance', source: 'download' })}
            >
              从 NuGet 获取
            </Button>
            <Button
              icon={HardDriveDownload}
              disabled={!!task}
              onClick={() => send({ op: 'enhance', source: 'file' })}
            >
              选择离线包
            </Button>
            {task && <Button onClick={() => send({ op: 'cancel' })}>停止</Button>}
          </div>
        </>
      )}
      {task && (
        <Note>
          {task.label} {task.total ? Math.floor((100 * (task.done ?? 0)) / task.total) + '%' : ''}
        </Note>
      )}
      <div className="button-row">
        <Button icon={FileText} kind="ghost" size="sm" onClick={() => send({ op: 'license' })}>
          查看 Microsoft SDK 许可条款
        </Button>
      </div>
      <div className="setting-title">
        <h3>符号来源</h3>
      </div>
      <p>每份样本分别选择本地目录、私有 PDB 和微软公共缓存。联网补证前可以逐项预览文件标识，模型授权互相独立。</p>
    </div>
  )
}
function Privacy() {
  const { state, send, settings } = useUI()
  const { file, temporary } = state
  const grant = file?.grant
  const inWindow = useGrantWindow(grant?.expires)
  const valid =
    grant && grant.projection === projectionVersion && grant.configId === settings?.configId && grant.remaining > 0 && grant.byteBalance > 0 && inWindow
  return (
    <div className="settings-body">
      <div className="setting-title">
        <h3>本机数据</h3>
        <Hint tone={temporary ? 'attention' : 'ok'}>{temporary ? '临时会话' : '账户加密保护'}</Hint>
      </div>
      <p>
        原始转储留在选取位置。
        {temporary
          ? '本次案件只在内存中保留，退出后无法恢复。'
          : '案件中的文件路径、调查内容、调试原文和发送记录由 Windows 当前账户保护。编号、时间和大小等元数据可见。'}
        严格离线时，请使用本机固定磁盘上的非同步目录，避开网络映射、按需下载与云备份。
      </p>
      <p className="body-desc">
        从历史案件移除记录不会删除转储、已导出的 HTML、公共缓存或已发送的副本。无法保证存储设备上的痕迹被彻底擦除。
      </p>
      <div className="setting-title">
        <h3>本案模型授权</h3>
        <Hint tone={valid && settings?.capabilities ? 'ok' : 'neutral'}>
          {!grant ? '未授权' : !valid ? '已失效' : !settings?.capabilities ? '待重新测试' : '已授权'}
        </Hint>
      </div>
      {grant && (
        <>
          <div className="grant-info">
            <strong>
              {grant.model} · {grant.scope.join(' / ')}
            </strong>
            <code>{grant.endpoint}</code>
            {valid && (
              <b className={grant.pause ? 'ok' : 'attention'}>
                {!settings?.capabilities && '重新测试通过后，'}
                {grant.pause
                  ? '每次发送前均需确认'
                  : grant.fields.question
                    ? '新问题原文单独确认，本轮内可自动追加'
                    : '授权范围内的后续请求可自动发送'}
              </b>
            )}
            <p>
              {[
                '结构事实',
                grant.fields.names ? '模块名' : '模块别名',
                grant.fields.versions ? '含版本字段' : '隐藏版本字段',
                grant.fields.question ? '含问题原文' : grant.projection === projectionVersion ? '仅问题类型与核对主题' : '仅问题类型'
              ]
                .filter(Boolean)
                .join(' · ')}
            </p>
            <span>
              {valid
                ? '剩余 ' +
                  grant.remaining +
                  ' 次 · ' +
                  formatSize(grant.byteBalance) +
                  ' · ' +
                  stamp(grant.expires) +
                  ' 到期'
                : '如需继续使用模型，请在调查助手中重新核对授权。'}
            </span>
          </div>
          <Button icon={FileLock2} kind="danger" onClick={() => send({ op: 'revoke' })}>
            撤销本案授权
          </Button>
        </>
      )}
      {!grant && (
        <p>
          {file
            ? '调查助手默认在本地工作。使用模型前需选择样本、可见字段和额度。'
            : '打开案件后查看该案的授权范围和发送记录。'}
        </p>
      )}
      <div className="setting-title">
        <h3>本案模型请求</h3>
        <Hint>{file?.sends.length ?? 0}</Hint>
      </div>
      {file?.sends.length ? (
        [...file.sends].reverse().map((s) => (
          <div className="send-record" key={s.ref}>
            <div className="inline">
              <Hint tone={s.status === 'completed' ? 'ok' : 'attention'}>
                {
                  {
                    sending: '发送中',
                    completed: '已完成',
                    failed: '失败',
                    cancelled: '已取消',
                    unknown: '结果未知'
                  }[s.status]
                }
              </Hint>
              <b>{s.request.model}</b>
              <div className="grow" />
              <small>{stamp(s.sentAt)}</small>
            </div>
            <code>{s.request.endpoint}</code>
            <div className="inline">
              <small>
                {modelModeLabel[s.request.mode]} · {formatSize(s.request.bytes)} ·{' '}
                {s.receipt?.usage.totalTokens == null ? '用量未知' : s.receipt.usage.totalTokens + ' tokens'}
                {s.receipt?.httpStatus && ' · HTTP ' + s.receipt.httpStatus}
              </small>
              <div className="grow" />
              <Refs ids={[s.ref]} />
            </div>
          </div>
        ))
      ) : (
        <p className="privacy-empty">
          <Fingerprint size={17} />
          没有本案模型发送记录
        </p>
      )}
      <Note>
        即使端点位于本机，服务也可能转发请求。中止或撤销无法收回已经发出的内容。
        测试连接只使用合成问题。公共符号访问可在调试记录里核对。
      </Note>
    </div>
  )
}
export function Settings({ initial }: { initial?: string }) {
  const { close, settings } = useUI()
  const [tab, select] = useState<Tab>(initial === 'runtime' || initial === 'privacy' ? initial : 'model')
  const [probe, progress] = useState<Probe>()
  return (
    <Surface title="设置" sub="Kernel Dump Agent V2" icon={Settings2} onClose={close} size="wide">
      <div className="setting-layout">
        <div className="setting-tabs">
          {(Object.keys(tabs) as Tab[]).map((key) => {
            const { name, icon: Icon } = tabs[key]
            return (
              <button
                key={key}
                className={cn('nav-item', tab === key && 'active')}
                aria-current={tab === key ? 'page' : undefined}
                data-testid={'setting-' + key}
                onClick={() => select(key)}
              >
                <Icon />
                {name}
              </button>
            )
          })}
        </div>
        <div className={cn('setting-scroll', tab === 'model' && settings ? 'model-layout' : 'scroll')} key={tab}>
          {tab === 'model' ? (
            settings ? (
              <ModelForm key={settings.configId} saved={settings} probe={probe} progress={progress} />
            ) : (
              <Empty title="无法读取模型配置" detail="你仍可使用本地规则调查。" />
            )
          ) : tab === 'runtime' ? (
            <Runtime />
          ) : (
            <Privacy />
          )}
        </div>
      </div>
    </Surface>
  )
}
