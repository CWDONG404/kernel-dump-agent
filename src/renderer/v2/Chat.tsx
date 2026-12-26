import { useEffect, useRef, useState } from 'react'
import {
  ArrowRight,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CirclePause,
  Cpu,
  History,
  ListChecks,
  LoaderCircle,
  LockKeyhole,
  MessageCircle,
  Microscope,
  Orbit,
  PanelRightClose,
  ScanSearch,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Square
} from 'lucide-react'
import {
  type AskScope,
  type GrantInput,
  type Turn,
  formatSize,
  current,
  askTargets,
  pairScopes,
  projectionVersion,
  scopeLabel
} from '../../shared/v2/case'
import { cn, Button, Dot, Field, Hint, hour, Note, Refs, Surface, Switch, useCase, when } from './common'
import { useGrantWindow } from './Settings'
import { diagnostic } from '../../shared/v2/live'
import { isInPage } from '../../shared/v2/operation'
import { peerPrompt, pagePrompt, peerLab } from '../../shared/v2/lab'
export interface Prompt {
  goal: string
  scope?: AskScope
  compose?: boolean
}
function Transcript({ turn, working = false }: { turn: Turn; working?: boolean }) {
  const [open, setOpen] = useState(false)
  const { modal, judgment } = useCase()
  const changed = turn.endVersion !== turn.startVersion
  const old = !!judgment && turn.endVersion < judgment.version
  const newSteps = turn.steps.filter((s) => s.source === 'new' || s.source === 'replay')
  const historical = turn.steps.filter((s) => s.source === 'existing')
  const contested = turn.modelChecks?.some((c) => c.mismatch)
  const missing = turn.modelChecks?.some((c) => !c.cited)
  const local = turn.localRefs ?? (turn.modelNote ? [] : turn.refs)
  return (
    <div className="turn" data-testid={working ? 'working-turn' : 'completed-turn'}>
      <div className="author-line">
        <span>{scopeLabel(turn.scope)}</span> · {hour(turn.at)}
      </div>
      <div className="question">{turn.goal}</div>
      <div className="agent-name">
        {working ? <LoaderCircle className="spin" size={16} /> : <Orbit size={17} />}
        <strong>{turn.method === 'local' ? '本地调查' : (turn.modelName ?? '模型辅助')}</strong>
        <small>
          {turn.method === 'model' ? turn.strategy + ' · ' : ''}
          {when(turn.elapsedMs)}
        </small>
      </div>
      {!!turn.steps.length && (
        <div className="trace">
          <button className="trace-head" onClick={() => setOpen(!open)} aria-expanded={open || working}>
            <ListChecks size={14} />
            <span>
              {working ? '正在核查' : turn.steps.length + ' 步'}
              {newSteps.length
                ? ' · ' + newSteps.length + ' 次' + (newSteps[0]?.source === 'replay' ? '回放' : '查询')
                : ''}
              {historical.length ? ' · 复用 ' + historical.length : ''}
            </span>
            {turn.calls > 0 && <small>{turn.calls} 次请求</small>}
            {open || working ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </button>
          {(open || working) && (
            <div className="trace-list">
              {turn.steps.map((step, i) => (
                <div key={i} className="trace-item">
                  <span>
                    <Dot
                      tone={
                        step.source === 'denied'
                          ? 'bad'
                          : step.source === 'model'
                            ? 'purple'
                            : step.source === 'existing'
                              ? 'neutral'
                              : 'ok'
                      }
                    />
                    <b>
                      {scopeLabel(step.sample)} · {step.title}
                    </b>
                  </span>
                  <p>{step.purpose}</p>
                  <small>{step.outcome}</small>
                  <Refs ids={step.refs} limit={3} />
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      {working ? (
        <p className="thinking">根据新记录核对当前解释…</p>
      ) : (
        <>
          {(changed || old) && (
            <button
              className="revision-link"
              title="对照判断及引用变化"
              onClick={() => modal('revision', String(old ? turn.endVersion : turn.startVersion))}
            >
              <History size={14} />
              {old
                ? '当时 v' + turn.endVersion + ' · 当前 v' + judgment.version
                : '判断已更新 · v' + turn.startVersion + ' → v' + turn.endVersion}
              <ChevronRight size={13} />
            </button>
          )}
          <div className="answer">{turn.answer}</div>
          <Refs ids={local} limit={5} />
          {turn.modelNote && (
            <div className="model-note">
              <span>模型意见 · {contested ? '与记录可能冲突' : '需复核'}</span>
              <small>模型只看过授权内容。请对照原文核实解释。</small>
              {turn.modelChecks?.length ? (
                <div className={cn('claim-review', contested && 'disputed')} data-testid="claim-review">
                  <strong>
                    {contested ? '请先复核标记的陈述' : missing ? '部分现场记录未被引用' : '核对本轮现场记录'}
                  </strong>
                  {turn.modelChecks.map((c) => (
                    <div key={c.sample + c.ref} className={cn('claim-row', c.mismatch && 'disputed')}>
                      <div>
                        <b>{c.sample}</b> {c.observation}
                      </div>
                      <div className="inline">
                        <small>
                          {c.mismatch ? '可能不符 · ' : ''}
                          {c.cited ? '模型已引' : '模型未引'}
                        </small>
                        <Refs ids={[c.ref]} />
                      </div>
                    </div>
                  ))}
                </div>
              ) : null}
              <p>{turn.modelNote}</p>
              <Refs ids={turn.modelRefs ?? []} />
              {!turn.localRefs && (
                <div>
                  <small>旧记录合并引用</small> <Refs ids={turn.refs} />
                </div>
              )}
            </div>
          )}
          {turn.hypotheses.length > 0 && (
            <details className="hypotheses">
              <summary>
                <Microscope size={15} />
                假设与反证 · {turn.hypotheses.length}
                <ChevronDown size={14} />
              </summary>
              {turn.hypotheses.map((h) => (
                <div key={h.id}>
                  <b>{h.title}</b>
                  <p>{h.prediction}</p>
                  <div className="inline wrap">
                    <Hint
                      tone={h.verdict === 'challenged' ? 'bad' : h.verdict === 'supported' ? 'ok' : 'attention'}
                    >
                      {
                        { challenged: '有反证', supported: '有支持', blocked: '证据不足', open: '待验证' }[
                          h.verdict
                        ]
                      }
                    </Hint>
                    <Refs ids={[...h.against, ...h.support]} />
                  </div>
                  <small>{h.next}</small>
                </div>
              ))}
            </details>
          )}
          <small className={cn('stop-text', turn.steps.some((s) => s.source === 'denied') && 'attention')}>
            <CirclePause size={13} />
            {turn.stop}
          </small>
        </>
      )}
    </div>
  )
}

const freshGrant = (): GrantInput => ({
  fields: { names: false, question: false, versions: false },
  pause: false,
  requests: 6,
  bytes: 160000
})

export function Chat({ prompt, consumed }: { prompt?: Prompt; consumed: () => void }) {
  const {
    file,
    sample,
    page,
    askScope: scope,
    askOnly,
    state,
    settings,
    showAgent,
    toast,
    send,
    modal,
    busy,
    agentOpen
  } = useCase()
  const [value, setValue] = useState('')
  const [selectedModel, setSelectedModel] = useState<string>()
  const [strategy, setStrategy] = useState<'D3' | 'B+'>('D3')
  const [pending, setPending] = useState<Prompt>()
  const [configure, setConfigure] = useState(false)
  const [grant, setGrant] = useState<GrantInput>(freshGrant)
  const [turns, setTurns] = useState(10)
  const [menu, setMenu] = useState(false)
  const log = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const busyRef = useRef(false)
  const multi = file.samples.length > 1
  const selectedSamples = file.samples.filter((s) => askTargets(scope).includes(s.id))
  const group = selectedSamples.length > 1
  const model = selectedModel === settings?.configId && !!settings?.capabilities
  const loopback = /^https?:\/\/(?:127\.0\.0\.1|\[::1\]|localhost)(?::\d+)?(?:\/|$)/i.test(settings?.baseUrl ?? '')
  const inWindow = useGrantWindow(file.grant?.expires)
  useEffect(() => {
    if (!settings?.capabilities) setSelectedModel(undefined)
  }, [settings?.capabilities])
  const granted =
    settings?.configId === file.grant?.configId &&
    file.grant &&
    file.grant.projection === projectionVersion &&
    inWindow &&
    file.grant.remaining > 0 &&
    file.grant.byteBalance > 0 &&
    selectedSamples.length > 0 &&
    selectedSamples.every((s) => file.grant?.scope.includes(s.id))
  const consent = granted ? file.grant : undefined
  const investigate = async (draft: Prompt, permission?: GrantInput) => {
    if (!draft.goal.trim() || busy || busyRef.current) return
    const target = draft.scope ?? scope
    if (model && !permission && (!granted || target !== scope || configure)) {
      setGrant(freshGrant())
      setPending(draft)
      return
    }
    busyRef.current = true
    setValue('')
    setPending(undefined)
    setMenu(false)
    setConfigure(false)
    try {
      const result = await send({
        op: 'ask',
        input: {
          goal: draft.goal.trim(),
          scope: target,
          method: model ? 'model' : 'local',
          strategy,
          grant: permission
        }
      })
      if (!result.ok) setValue(draft.goal)
    } finally {
      busyRef.current = false
      input.current?.focus()
    }
  }
  useEffect(() => {
    if (!prompt) return
    if (!busy) {
      consumed()
      if (prompt.compose) {
        if (value.trim() && value !== prompt.goal) {
          toast('已保留未发送的问题。清空输入框后可填入追问。', 'attention')
        } else {
          if (prompt.scope) askOnly(prompt.scope)
          setValue(prompt.goal)
        }
        requestAnimationFrame(() => input.current?.focus())
        return
      }
      void investigate(prompt)
    }
  }, [prompt, busy])
  useEffect(() => {
    if (!agentOpen) return
    const el = log.current
    const last = el?.querySelector<HTMLElement>('.turn:last-child')
    if (el && last) {
      // 保留新一轮问题和回答的开头，长答复允许用户自行向下核查。
      const top = last.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop - 15
      el.scrollTop = state.draft ? el.scrollHeight : Math.max(0, top)
    }
  }, [file.turns.length, state.draft?.steps.length, state.draft?.id, agentOpen])
  useEffect(() => {
    const el = input.current
    if (el) {
      el.style.height = 'auto'
      el.style.height = Math.min(144, Math.max(50, el.scrollHeight)) + 'px'
    }
  }, [value, agentOpen])
  const candidate = current(file)
    ?.findings.find((f) => f.target === selectedSamples[0]?.id)
    ?.candidates.find((c) => c.role !== 'observer')
  const peers = peerLab(file.lab)
  const pageIO = selectedSamples.some(isInPage)
  const hasLive = selectedSamples.some((s) => diagnostic(s.open?.value.code))
  const questions = group
    ? [
        peers
          ? peerPrompt(selectedSamples[0]!.id)
          : pageIO
            ? pagePrompt
            : file.lab
              ? '请补查这两份转储的访问目标'
              : hasLive
                ? '比较这些转储的采集方式和现场证据'
                : '这几次蓝屏是同一个问题吗？',
        '请寻找能够推翻共同缺陷的证据',
        '哪份样本最值得进一步分析？',
        '目前交给研发还缺什么证据？'
      ]
    : [
        hasLive
          ? '这份转储能证明发生蓝屏吗？'
          : pageIO
            ? pagePrompt
            : candidate
              ? '为什么优先检查这个驱动？'
              : '现在能确认哪些现场信息？',
        candidate ? '尝试推翻当前判断，它可能只是受害者吗？' : '目前交给研发还缺什么证据？',
        '继续检查其他线程',
        '当前符号能支持这个判断吗？'
      ]
  const draft = state.draft
  const frozen = selectedSamples.find((s) => s.symbolSnapshot)
  const ready = !!file.judgments.length && !frozen
  return (
    <aside className={cn('copilot', !agentOpen && 'hidden')} aria-label="调查助手">
      <header>
        <Orbit size={19} className="purple" />
        <h3>调查助手</h3>
        <div className="grow" />
        <Button
          icon={SlidersHorizontal}
          kind="ghost"
          title="调查方式和授权"
          size="sm"
          onClick={() => setMenu(!menu)}
        />
        <Button
          icon={PanelRightClose}
          kind="ghost"
          title="收起调查助手"
          size="sm"
          onClick={() => showAgent(false)}
        />
      </header>
      {menu && (
        <div className="chat-menu">
          <div className="inline">
            <strong>调查方式</strong>
            <div className="grow" />
            <button className="link" onClick={() => modal('settings', 'model')}>
              配置模型 <ArrowRight size={13} />
            </button>
          </div>
          <button
            className={cn('mode-button', !model && 'active')}
            disabled={busy}
            onClick={() => {
              setSelectedModel(undefined)
              setMenu(false)
            }}
          >
            <Cpu size={16} />
            <div>
              <b>本地规则</b>
              <small>只用本地工具与专业检查，不调用模型</small>
            </div>
          </button>
          <button
            className={cn('mode-button', model && 'active')}
            disabled={busy}
            onClick={() => {
              if (!settings?.capabilities) return modal('settings', 'model')
              setSelectedModel(settings.configId)
            }}
          >
            <Sparkles size={16} />
            <div>
              <b>{settings?.capabilities ? settings.model : '模型辅助'}</b>
              <small>{settings?.capabilities ? '由模型选择已授权的调查动作' : '需先配置并测试连接'}</small>
            </div>
          </button>
          {model && (
            <>
              <Field label="三轮内的动作选择">
                <select
                  value={strategy}
                  disabled={busy}
                  onChange={(e) => setStrategy(e.target.value as 'D3' | 'B+')}
                >
                  <option value="D3">D3 · 自主组合调查路径</option>
                  <option value="B+">B+ · 选择固定检查批次</option>
                </select>
              </Field>
              <Switch label="下次提问时重设授权" checked={configure} onChange={setConfigure} />
              {file.grant && (
                <Button size="sm" onClick={() => send({ op: 'revoke' })}>
                  撤销案件授权
                </Button>
              )}
            </>
          )}
          <small>每个问题最多 8 个动作、90 秒。模型模式另限 3 次请求。</small>
        </div>
      )}
      <div className="chat-log scroll" ref={log}>
        {file.turns.length > turns && (
          <Button kind="ghost" size="sm" onClick={() => setTurns(turns + 10)}>
            显示更早的调查
          </Button>
        )}
        {!file.turns.length && !draft && (
          <div className="chat-intro">
            <div className="agent-name">
              <span className="orbit-icon">
                <Orbit size={22} />
              </span>
              <div>
                <h3>{frozen ? '请先恢复符号环境' : ready ? '继续调查' : '正在读取现场'}</h3>
                <small>
                  {file.evidence.length} 条本案记录 · {file.samples.length} 个样本
                </small>
              </div>
            </div>
            <p>
              {file.lab
                ? !ready
                  ? '正在使用本机 DbgEng 读取合成转储。'
                  : group
                    ? peers
                      ? '本机合成实读。先核实一个访问目标，再从其余样本中寻找可以验证或反驳的位置。'
                      : pageIO
                        ? '本机合成实读。两份转储的指令和访问目标相同。检查异常记录的第三个参数，复核共同假设。'
                        : '已用本机 DbgEng 读取两份合成转储。选择下方问题，核对相同故障位置背后的访问差异。'
                    : '当前只查样本 ' + selectedSamples[0]?.id + '。切换到全案可比较访问目标。'
                : file.replay
                  ? '这是合成练习。试着追问交接状态，观察新证据如何改变判断。'
                  : model
                    ? '模型可在授权范围内选择样本、调用只读工具并核对假说。'
                    : '当前使用本地规则。可解释已有证据，也可针对线程、现场或符号发起补查。'}
            </p>
            <div className="questions">
              {questions.map((q, i) => (
                <button
                  key={q}
                  disabled={busy || !ready}
                  data-testid={'suggestion-' + i}
                  onClick={() => investigate({ goal: q })}
                >
                  {i === 1 ? <ScanSearch size={15} /> : <MessageCircle size={15} />}
                  <span>{q}</span>
                  <ArrowRight size={14} />
                </button>
              ))}
            </div>
            {!model && (
              <button
                className="link connect-link"
                onClick={() =>
                  settings?.capabilities ? setSelectedModel(settings.configId) : modal('settings', 'model')
                }
              >
                <Sparkles size={14} />
                {settings?.capabilities ? '使用已测试的模型' : '接入自己的模型'}
              </button>
            )}
          </div>
        )}
        {file.turns.slice(-turns).map((t) => (
          <Transcript key={t.id} turn={t} />
        ))}
        {draft && <Transcript key={draft.id} working turn={draft} />}
      </div>
      <div className="composer-box">
        {file.turns.length > 0 && ready && !busy && (
          <div className="quick-row">
            {[questions[1]!, questions.at(-1)!].map((q, i) => (
              <button key={q} onClick={() => investigate({ goal: q })}>
                {i === 0 ? '寻找反例' : group ? '交接缺口' : '核对符号'}
              </button>
            ))}
            <button onClick={() => modal('tool', undefined, selectedSamples[0]?.id ?? sample.id)}>只读工具</button>
          </div>
        )}
        <div className="composer">
          {frozen && <div className="scope-hint">{frozen.id} 仅有历史证据，请重新加载符号或切换提问范围。</div>}
          {page === 'symbols' && scope !== sample.id && multi && (
            <div className="scope-hint">
              正在核对 {sample.id}，提问范围为{scopeLabel(scope)}。
              <button className="link" onClick={() => askOnly(sample.id)}>
                只问 {sample.id}
              </button>
            </div>
          )}
          <div className="composer-top">
            <span className="scope-select">
              <TargetGlyph />
              <select
                aria-label="提问范围"
                disabled={busy}
                value={multi ? scope : sample.id}
                onChange={(e) => askOnly(e.target.value as AskScope)}
              >
                {multi && <option value="all">全案 · {file.samples.length} 份</option>}
                {file.samples.length === 3 &&
                  pairScopes.map((p) => (
                    <option key={p} value={p}>
                      只问 {scopeLabel(p)}
                    </option>
                  ))}
                {file.samples.map((s) => (
                  <option key={s.id} value={s.id}>
                    样本 {s.id}
                  </option>
                ))}
              </select>
              <ChevronDown size={11} />
            </span>
            {model && consent && !configure && (
              <small>
                剩余 {consent.remaining} 次 · {formatSize(consent.byteBalance)}
              </small>
            )}
          </div>
          <textarea
            ref={input}
            rows={2}
            disabled={!ready}
            value={value}
            placeholder={
              group
                ? scope === 'all'
                  ? '询问这些样本，或提出新的假设…'
                  : '只问 ' + scopeLabel(scope) + '，核对共性与反例…'
                : '询问现场、驱动或继续补查…'
            }
            aria-label="调查问题"
            maxLength={2400}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                void investigate({ goal: value })
              }
            }}
          />
          <div className="inline composer-actions">
            <button className="method" title="切换调查方式" onClick={() => setMenu(!menu)}>
              {model ? <Sparkles size={14} /> : <Cpu size={14} />}
              <span>{model ? settings?.model : '本地规则'}</span>
              <ChevronDown size={12} />
            </button>
            <div className="grow" />
            {busy && draft ? (
              <Button
                icon={Square}
                size="sm"
                kind="danger"
                title="停止调查"
                onClick={() => send({ op: 'cancel' })}
              />
            ) : (
              <Button
                data-testid="send"
                icon={ArrowUp}
                kind="solid"
                title="发送问题"
                disabled={busy || !ready || !value.trim()}
                onClick={() => investigate({ goal: value })}
              />
            )}
          </div>
        </div>
        <div className="composer-security">
          <LockKeyhole size={12} />
          {!model
            ? '仅本机处理 · 不调用模型'
            : !consent || configure
              ? '发送前核对授权 · 每轮至多 3 次请求'
              : consent.pause
                ? '每次发送前均需确认'
                : consent.fields.question
                  ? '问题原文单独确认 · 本轮可自动追加'
                  : '仅限已授权字段 · 后续请求可自动发送'}
        </div>
      </div>
      {pending && (
        <Surface
          title="本案模型授权"
          icon={ShieldCheck}
          sub={
            settings?.capabilities
              ? { chat: 'Chat Completions', responses: 'Responses', ollama: 'Ollama 原生' }[
                  settings.capabilities.protocol
                ] +
                ' · ' +
                settings.model
              : settings?.model
          }
          onClose={() => {
            setValue(pending.goal)
            setPending(undefined)
          }}
          foot={
            <>
              <Button
                onClick={() => {
                  setValue(pending.goal)
                  setPending(undefined)
                }}
              >
                取消
              </Button>
              <Button kind="solid" onClick={() => investigate(pending, grant)}>
                查看完整请求 <ArrowRight size={16} />
              </Button>
            </>
          }
        >
          <div className="form-stack">
            <div data-testid="grant-destination">
              <div className="destination">
                <span>{loopback ? '回环服务' : '网络服务'}</span>
                <code>{settings?.baseUrl}</code>
              </div>
              <small>
                {loopback
                  ? '本机服务仍可能向外转发数据，请先核实服务配置。'
                  : '服务端可能保留提交的内容，请先核实接收方。'}
              </small>
            </div>
            <Note>
              授权仅覆盖
              {(pending.scope ?? scope) === 'all' ? '当前全案样本' : scopeLabel(pending.scope ?? scope)}
              。默认发送问题类型与核对主题、诊断码、模块别名与符号状态、提取的现场特征、记录编号和可选动作。授权最长 8 小时。
            </Note>
            {file.grant && (
              <Note tone="attention">
                点击“查看完整请求”即撤销旧授权。拒绝发送或生成失败不会恢复旧授权。确认发送后启用新额度，保留历史记录。
              </Note>
            )}
            {(['names', 'versions', 'question'] as const).map((k, i) => (
              <Switch
                key={k}
                label={['模块名称', '系统与模块版本', '问题原文'][i]!}
                detail={
                  [
                    '保留可识别的模块基础名',
                    '允许对照驱动版本和系统构建',
                    '原文可能含其他样本或敏感内容，每个新问题单独确认'
                  ][i]
                }
                checked={grant.fields[k]}
                onChange={(v) => setGrant({ ...grant, fields: { ...grant.fields, [k]: v } })}
              />
            ))}
            <div className="form-grid">
              <Field label="本次授权请求上限">
                <select
                  value={grant.requests}
                  onChange={(e) => setGrant({ ...grant, requests: Number(e.target.value) })}
                >
                  {[1, 3, 6, 12, 30].map((n) => (
                    <option key={n} value={n}>
                      {n} 次
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="本次正文总量上限">
                <select
                  value={grant.bytes}
                  onChange={(e) => setGrant({ ...grant, bytes: Number(e.target.value) })}
                >
                  {[32000, 72000, 160000, 512000, 1000000].map((n) => (
                    <option key={n} value={n}>
                      {formatSize(n)}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
            <Switch
              label="每次发送前都需确认"
              detail={
                grant.requests === 1
                  ? '此次仅允许发送 1 次，后续需重新授权。'
                  : grant.pause
                    ? '每次请求都会展示完整正文，确认后才会发送。'
                    : grant.fields.question
                      ? '本轮内可自动追加。每个新问题的原文仍需单独确认。'
                      : '后续请求可在当前授权范围内自动发送，直至额度用尽、到期或撤销。'
              }
              checked={grant.pause}
              disabled={grant.requests === 1}
              onChange={(pause) => setGrant({ ...grant, pause })}
            />
          </div>
        </Surface>
      )}
    </aside>
  )
}
function TargetGlyph() {
  return <CircleCheck size={13} />
}
