import { useState } from 'react'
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
  type ModelProfile,
  type ModelProvider,
  type ModelSettings
} from '../../shared/v2/model'
import { formatSize } from '../../shared/v2/case'
import { Button, Empty, Field, Hint, Note, Refs, Surface, Switch, cn, stamp, useUI } from './common'

const tabs = {
  model: { name: '模型与密钥', icon: Sparkles },
  runtime: { name: '调试环境', icon: Cpu },
  privacy: { name: '隐私与授权', icon: ShieldCheck }
}
type Tab = keyof typeof tabs
const keyLabel = { memory: '仅本次进程', encrypted: 'Windows 用户加密', locked: '凭据已锁定', none: '未设置' }
function ModelForm({ saved }: { saved: ModelSettings }) {
  const { send, state } = useUI()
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
  function preset(provider: ModelProvider) {
    const { model, baseUrl } = MODEL_PRESETS[provider]
    set({ ...profile, provider, model, baseUrl, protocol: 'auto' })
    change('')
    keep(false)
    clear(false)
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
    <div className="settings-body">
      <div className="setting-title">
        <h3>模型服务</h3>
        <Hint tone={!dirty && caps ? 'ok' : 'neutral'}>{dirty ? '未保存' : caps ? '已测试' : '尚未测试'}</Hint>
      </div>
      <p className="body-desc">默认使用本机规则。保存配置后，测试连接并在调查助手中选择模型。每个案件单独授权。</p>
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
          }}
        />
      </Field>
      <div className="form-pair">
        <Field label="请求协议">
          <select
            value={profile.protocol}
            onChange={(e) => set({ ...profile, protocol: e.target.value as ModelProfile['protocol'] })}
          >
            <option value="auto">自动探测</option>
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
                : '可留空供无鉴权的本机服务使用。'
        }
      >
        <input
          type="password"
          spellCheck={false}
          data-testid="api-key"
          autoComplete="new-password"
          maxLength={2048}
          value={secret}
          placeholder={same && stored && !erase ? '已保存，留空保留当前密钥' : '仅用于向所选接口鉴权'}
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
      <div className="button-row">
        <Button
          icon={Save}
          kind="solid"
          data-testid="save-model"
          disabled={
            !dirty ||
            busy ||
            !profile.model.trim() ||
            !profile.baseUrl.trim() ||
            profile.timeoutMs < 1000 ||
            profile.timeoutMs > 300000
          }
          onClick={save}
        >
          保存配置
        </Button>
        <Button
          icon={Unplug}
          data-testid="probe"
          disabled={dirty || busy || (hosted && !stored) || saved.keyState === 'locked'}
          onClick={() => send({ op: 'probe' })}
        >
          测试连接与能力
        </Button>
        {busy && (
          <Button icon={X} onClick={() => send({ op: 'cancel' })}>
            停止
          </Button>
        )}
      </div>
      {caps && !dirty && (
        <div className="probe-results">
          <div className="setting-title">
            <h3>{caps.protocol === 'chat' ? 'Chat Completions' : 'Responses'}</h3>
            <small>{stamp(caps.testedAt)}</small>
          </div>
          <div className="inline">
            {[
              ['函数调用', caps.tools],
              ['结构化输出', caps.structured],
              ['JSON 模式', caps.jsonMode]
            ].map(([label, supported]) => (
              <Hint key={String(label)} tone={supported ? 'ok' : 'neutral'}>
                {label} · {supported ? '可用' : '未验证'}
              </Hint>
            ))}
          </div>
          <small>实际发起 {caps.probes.length} 次探测，结果仅适用于本次测试的端点与模型。</small>
        </div>
      )}
    </div>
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
  const valid =
    grant &&
    grant.configId === settings?.configId &&
    grant.remaining > 0 &&
    grant.byteBalance > 0 &&
    Date.parse(grant.expires) > Date.now()
  return (
    <div className="settings-body">
      <div className="setting-title">
        <h3>本机数据</h3>
        <Hint tone={temporary ? 'attention' : 'ok'}>{temporary ? '临时会话' : '账户加密保护'}</Hint>
      </div>
      <p>
        原始转储留在选取位置。案件保存文件路径、调查内容、调试原文和发送记录。请用受信任的 Windows
        用户账户，妥善保护备份和导出文件。需要严格离线时，请选用本机固定磁盘上的非同步目录，避开网络映射、按需下载与云备份。
      </p>
      <p className="body-desc">
        从历史案件移除记录不会删除转储、已导出的 HTML、公共缓存或已发送的副本。无法保证存储设备上的痕迹被彻底擦除。
      </p>
      <div className="setting-title">
        <h3>本案模型授权</h3>
        <Hint tone={valid ? 'ok' : 'neutral'}>{!grant ? '未授权' : valid ? '已授权' : '已失效'}</Hint>
      </div>
      {grant && (
        <>
          <div className="grant-info">
            <strong>
              {grant.model} · {grant.scope.join(' / ')}
            </strong>
            <code>{grant.endpoint}</code>
            <p>
              {[
                '结构事实',
                grant.fields.names && '模块名',
                grant.fields.versions && '版本',
                grant.fields.question && '问题原文需单独确认'
              ]
                .filter(Boolean)
                .join(' · ')}
            </p>
            <span>
              剩余 {grant.remaining} 次 · {formatSize(grant.byteBalance)} · {stamp(grant.expires)} 到期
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
        <h3>案件请求记录</h3>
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
                {formatSize(s.request.bytes)} · {s.receipt?.usage.totalTokens ?? '未知'} tokens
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
      <Note>即使端点位于本机，服务也可能转发请求。测试连接只使用合成问题。公共符号访问可在调试记录里核对。</Note>
    </div>
  )
}
export function Settings({ initial }: { initial?: string }) {
  const { close, settings } = useUI()
  const [tab, select] = useState<Tab>(initial === 'runtime' || initial === 'privacy' ? initial : 'model')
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
                data-testid={'setting-' + key}
                onClick={() => select(key)}
              >
                <Icon />
                {name}
              </button>
            )
          })}
        </div>
        <div className="setting-scroll scroll" key={tab}>
          {tab === 'model' ? (
            settings ? (
              <ModelForm key={settings.configId} saved={settings} />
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
