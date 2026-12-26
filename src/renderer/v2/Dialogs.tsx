import { useEffect, useRef, useState } from 'react'
import {
  ArrowRight,
  ArrowUpRight,
  BookOpen,
  Check,
  Copy,
  FileDown,
  FileInput,
  Files,
  FileUp,
  FlaskConical,
  FolderOpen,
  History,
  LibraryBig,
  LockKeyhole,
  Pencil,
  Search,
  Settings2,
  ShieldCheck,
  SquareTerminal,
  Trash2,
  Unplug
} from 'lucide-react'
import { manualContext } from './manual-context'
import './styles/handoff.css'
import { bindHandoff } from '../../shared/v2/handoff'
import {
  current,
  handoffId,
  type PermissionPreview,
  type Scope,
  type Target
} from '../../shared/v2/case'
import type { ManualInput, ReportOptions, ReportPreview, Request, TrialInput } from '../../shared/v2/desktop'
import {
  Button,
  Empty,
  Field,
  Hint,
  Note,
  Refs,
  Surface,
  Switch,
  cn,
  destinations,
  pages,
  sampleName,
  stamp,
  useCase,
  useUI,
  type DialogSpec
} from './common'
import { CaseList, DemoLauncher } from './Home'
import { RevisionDiff } from './RevisionDiff'
import { ModuleView, ToolView } from './Evidence'
import { modelModeLabel, Settings } from './Settings'

export function Consent({ data }: { data: PermissionPreview }) {
  const { send } = useUI()
  const [agreed, change] = useState(false)
  const [busy, set] = useState(false)
  const decide = async (allow: boolean) => {
    if (!busy) {
      set(true)
      await send({ op: 'consent', id: data.id, allow })
      set(false)
    }
  }
  const license = data.kind === 'enhancement'
  const localRoot = data.kind === 'localRoot'
  const scope = data.symbolScope
  const symbol = data.kind === 'image' || data.kind === 'pdb' ? data.symbolAction : undefined
  const symbolLabel = symbol && {
    metadata: '仅查询标识',
    pdb: '允许下载 PDB',
    kernel: '允许缓存完整映像'
  }[symbol.purpose]
  const model = data.kind === 'model' || data.kind === 'probe'
  const policy = data.kind === 'model' ? data.modelPolicy : undefined
  const once = policy?.requests === 1
  const sends = once
    ? '仅发送本次请求，用完后需重新授权'
    : policy?.pause
      ? '每次发送前均需确认'
      : policy?.question
        ? '本轮可自动追加请求，下个问题原文需再确认'
        : '授权范围内的后续请求可自动发送'
  const approve = once || policy?.pause ? '确认本次发送' : policy?.fresh ? '授权并发送' : '确认本轮并发送'
  return (
    <Surface
      title={data.title}
      icon={LockKeyhole}
      sub={
        scope ? (
          <span data-testid="symbol-scope">
            样本 {scope.target} · 第 {scope.epoch} 代 ·{' '}
            {localRoot ? '本机目录' : data.kind === 'pdb' ? '微软公共符号' : '微软公开映像'}
          </span>
        ) : license ? (
          '可选组件与许可'
        ) : model ? (
          '模型请求预览'
        ) : (
          '微软公共符号 · 独立授权'
        )
      }
      size="wide"
      onClose={() => decide(false)}
      foot={
        <>
          {policy && (
            <div
              className={cn('consent-policy', !once && !policy.pause && 'automatic')}
              id="consent-policy"
              data-testid="consent-policy"
            >
              <strong>{sends}</strong>
              <span>
                {policy.fresh ? '本案上限' : '本案剩余'} {policy.requests} 次 · {policy.byteBalance} B ·{' '}
                {policy.expires ? stamp(policy.expires) + ' 到期' : '确认后 ' + policy.hours + ' 小时内有效'}
              </span>
            </div>
          )}
          <Button onClick={() => decide(false)} disabled={busy} data-testid="deny">
            取消
          </Button>
          <Button
            kind="solid"
            icon={ShieldCheck}
            loading={busy}
            disabled={license && !agreed}
            data-testid="consent"
            aria-describedby={policy ? 'consent-policy' : symbol ? 'symbol-request' : undefined}
            onClick={() => decide(true)}
          >
            {license
              ? '确认并获取'
              : data.kind === 'probe'
                ? '开始测试'
                : policy
                  ? approve
                  : model
                    ? '确认发送'
                    : localRoot
                      ? '加入目录并重载'
                      : symbolLabel ?? (data.kind === 'pdb' ? '允许下载' : '允许获取')}
          </Button>
        </>
      }
    >
      <div className="dialog-pad consent-body">
        <div className="destination">
          <span>{license || localRoot ? '来源' : '接收服务'}</span>
          <code>{data.destination}</code>
        </div>
        <Note tone="attention">{data.detail}</Note>
        {symbol && (
          <div className="symbol-request" id="symbol-request" data-testid="symbol-request">
            <div className="inline">
              <b>初始请求路径</b>
              <small>
                {symbol.purpose === 'pdb'
                  ? 'PDB 文件名 / GUID + Age（十六进制）/ 文件名'
                  : '映像名 / 时间戳 + 映像大小（十六进制）/ 映像名'}
              </small>
            </div>
            {symbol.paths.map((path) => <code key={path}>{path}</code>)}
          </div>
        )}
        {policy && (policy.replacing || policy.previous) && (
          <p className="body-desc">
            {policy.replacing && '原授权已撤销。'}
            {policy.previous && (
              <>
                本案此前预扣 {policy.previous.requests} 次，共 {policy.previous.bytes} B，含失败或结果未知的请求。
              </>
            )}
          </p>
        )}
        <div className="inline">
          <b id="consent-body-label">
            {data.kind === 'model' ? '完整请求正文' : localRoot ? '授权读取的目录' : symbol ? '本机核对字段' : '此次操作明细'}
          </b>
          <div className="grow" />
          {policy ? (
            <span className="body-desc">
              {modelModeLabel[policy.mode]} · 本次 {policy.bytes} B
              {policy.outputTokens && ' · 最多输出 ' + policy.outputTokens + ' token'}
            </span>
          ) : (
            data.budget && <Hint>{data.budget}</Hint>
          )}
        </div>
        <pre className="raw consent-text" role="region" aria-labelledby="consent-body-label" tabIndex={0}>
          {data.payload}
        </pre>
        {license && (
          <>
            <Button kind="ghost" size="sm" onClick={() => send({ op: 'license' })}>
              打开 Microsoft SDK 许可条款 <ArrowUpRight size={13} />
            </Button>
            <Switch label="已阅读条款，确认有权使用并同意上述用途" checked={agreed} onChange={change} />
          </>
        )}
      </div>
    </Surface>
  )
}
function Report() {
  const { file, send, close, busy } = useCase()
  const [opts, set] = useState<ReportOptions>({ names: false, versions: false, notes: false })
  const [preview, setPreview] = useState<{ data: ReportPreview; opts: ReportOptions; rev: number }>()
  const [issue, error] = useState(false)
  const [rev, reload] = useState(0)
  const [show, select] = useState<'summary' | 'html'>('summary')
  const ready = preview?.opts === opts && preview.rev === rev && !issue
  useEffect(() => {
    let dead = false
    error(false)
    window.kda
      .report(file.id, opts)
      .then((p) => {
        if (!dead) setPreview({ data: p, opts, rev })
      })
      .catch(() => {
        if (!dead) error(true)
      })
    return () => {
      dead = true
    }
  }, [file.id, opts, rev])
  const output = async (op: 'copy' | 'export') => {
    if (!ready || busy) return
    await send({ op, caseId: file.id, token: preview.data.token })
    reload((n) => n + 1)
  }
  return (
    <Surface
      title="交接报告"
      icon={FileUp}
      size="large"
      sub={'本机预览 · 判断 v' + current(file)?.version}
      onClose={close}
      foot={
        <>
          <span className="muted foot-message" data-testid="report-output-note">
            {show === 'summary' ? '复制会将预览中的整份摘要写入系统剪贴板。' : '导出的文件可独立离线打开，请妥善保管。'}
          </span>
          <div className="grow" />
          {show === 'summary' ? (
            <>
              <Button onClick={() => select('html')}>预览离线报告</Button>
              <Button
                disabled={!ready || busy}
                icon={Copy}
                kind="solid"
                data-testid="copy-report"
                onClick={() => output('copy')}
              >
                复制缺陷摘要
              </Button>
            </>
          ) : (
            <>
              <Button onClick={() => select('summary')}>查看缺陷摘要</Button>
              <Button
                disabled={!ready || busy}
                icon={FileDown}
                kind="solid"
                data-testid="export-report"
                onClick={() => output('export')}
              >
                导出 HTML
              </Button>
            </>
          )}
        </>
      }
    >
      <div className="report-layout">
        <div className="report-options scroll">
          <h3>显示范围</h3>
          <p>默认使用模块别名，排除原始调试文本、私有路径和模型对话。</p>
          <Switch
            label="显示模块名"
            detail="保留别名方便核对"
            checked={!!opts.names}
            disabled={busy}
            onChange={(names) => set({ ...opts, names })}
          />
          <Switch
            label="显示版本"
            detail="系统与驱动版本"
            checked={!!opts.versions}
            disabled={busy}
            onChange={(versions) => set({ ...opts, versions })}
          />
          <Switch
            label="复测原文"
            detail="场景、构建与人工备注"
            checked={!!opts.notes}
            disabled={busy}
            onChange={(notes) => set({ ...opts, notes })}
          />
          {opts.notes && <Note tone="attention">人工内容可能含敏感信息。发送前请检查两份输出。</Note>}
          <div className="report-facts">
            <span>{file.samples.length} 份样本</span>
            <span>{file.evidence.length} 条记录</span>
            <span>{file.judgments.length} 版判断</span>
          </div>
        </div>
        <div className="report-view" aria-busy={!ready && !issue}>
          <div className="segmented">
            {(['summary', 'html'] as const).map((k) => (
              <button key={k} className={cn(k === show && 'selected')} onClick={() => select(k)}>
                {k === 'summary' ? '缺陷摘要' : '离线报告'}
              </button>
            ))}
          </div>
          {issue ? (
            <Empty
              title="无法生成预览"
              detail="请检查本案初查和原始记录。"
              action={<Button onClick={() => reload((n) => n + 1)}>重新预览</Button>}
            />
          ) : !preview ? (
            <p>正在生成…</p>
          ) : show === 'summary' ? (
            <pre className="summary-view" data-testid="summary">
              {ready ? preview.data.summary : '正在生成…'}
            </pre>
          ) : (
            <iframe
              sandbox=""
              title="离线报告预览"
              srcDoc={preview.data.html}
              style={{ opacity: ready ? 1 : 0 }}
              inert={!ready}
            />
          )}
        </div>
      </div>
    </Surface>
  )
}
function Manual({ initial }: { initial?: Target }) {
  const { file, target, busy, send, close, go } = useCase()
  const [id, pick] = useState<Target>(initial ?? target)
  const s = file.samples.find((x) => x.id === id)!
  const [titles, rename] = useState<Partial<Record<Target, string>>>({})
  const title = titles[id] ?? 'WinDbg 核验记录'
  const [text, input] = useState('')
  const [state, setState] = useState<NonNullable<ManualInput['state']> | ''>('')
  const [moduleId, setModule] = useState('')
  const [phase, setPhase] = useState('')
  const [confirmation, setConfirmation] = useState<Extract<Request, { op: 'withdrawHandoff' }>>()
  const [receipt, setReceipt] = useState<{ caseId: string; sample: Target; prior: string; ref: string }>()
  const direction = s.waits?.value.state === 'queued' || s.waits?.value.state === 'forwarded' ? s.waits : undefined
  const annotation = direction?.value.origin === 'manual' ? direction : undefined
  const replayEvent = direction?.value.origin === 'replay'
  const confirming = confirmation?.caseId === file.id && confirmation.sample === id && confirmation.ref === annotation?.ref
  const withdraw = async () => {
    if (!confirming || busy) return
    const result = await send(confirmation)
    setConfirmation(undefined)
    if (result.ok && result.ref) {
      setReceipt({ caseId: file.id, sample: id, prior: confirmation.ref, ref: result.ref })
      // 保留用户尚未提交的原文，避免保存原文时顺带重新标注刚撤回的方向。
      setState('')
      setModule('')
      setPhase('')
    }
  }
  const layers = s.power?.value.layers
  const modules = s.modules.filter((m) => {
    if (!layers?.some((l) => l.moduleId === m.id)) return false
    try {
      bindHandoff(s, m.id)
      return true
    } catch {
      return false
    }
  })
  const context = manualContext(file, id)
  const canMark = !!s.power?.value.irp && modules.length > 0 && !s.symbolSnapshot && !replayEvent
  const submit = async () => {
    const result = await send({
      op: 'manual',
      entry: { sample: id, title, text, ...(state ? { moduleId, phase, state } : {}) }
    })
    if (result.ok) {
      close()
      go('lab', id)
    }
  }
  return (
    <Surface
      title="WinDbg 接管与回填"
      icon={SquareTerminal}
      onClose={close}
      size="wide"
      sub="保留独立调试会话，人工结果单独标记"
      foot={
        <>
          <Button onClick={close}>取消</Button>
          <Button
            icon={Check}
            kind="solid"
            disabled={busy || confirming || !text.trim() || !title.trim() || (!!state && (!canMark || !moduleId || !phase.trim()))}
            onClick={submit}
          >
            保存补证
          </Button>
        </>
      }
    >
      <div className="dialog-pad">
        <div className="form-pair">
          <Field label="关联样本">
            <select
              disabled={!!text || busy}
              value={id}
              onChange={(e) => {
                pick(e.target.value as Target)
                setConfirmation(undefined)
                setReceipt(undefined)
                setModule('')
                setState('')
                setPhase('')
              }}
            >
              {file.samples.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.id} · {sampleName(v)}
                </option>
              ))}
            </select>
          </Field>
          <Field label="记录标题">
            <input maxLength={100} value={title} onChange={(e) => rename({ ...titles, [id]: e.target.value })} />
          </Field>
        </div>
        {annotation && (
          <Note tone={confirming ? 'attention' : 'info'}>
            <div className="button-row" data-testid="manual-handoff">
              <strong>样本 {id} · 人工标注</strong>
              <Refs ids={[annotation.ref]} />
              <span>{annotation.value.state === 'queued' ? '发送前仍在等待' : '已交给下层'}</span>
              <div className="grow" />
              {confirming ? (
                <>
                  <Button size="sm" disabled={busy} onClick={() => setConfirmation(undefined)}>
                    保留标注
                  </Button>
                  <Button
                    size="sm"
                    kind="danger"
                    aria-describedby="withdraw-explanation"
                    data-testid="confirm-withdraw-handoff"
                    disabled={busy}
                    onClick={withdraw}
                  >
                    确认撤回
                  </Button>
                </>
              ) : (
                <Button
                  size="sm"
                  data-testid="withdraw-handoff"
                  disabled={busy}
                  onClick={() => setConfirmation({ op: 'withdrawHandoff', caseId: file.id, sample: id, ref: annotation.ref })}
                >
                  撤回交接标注
                </Button>
              )}
            </div>
            {confirming && (
              <p id="withdraw-explanation" role="status">
                当前交接方向将改为未知，重新计算判断。原始记录与历史版本保留，表单中的原文不会随本次撤回提交。
              </p>
            )}
          </Note>
        )}
        {receipt?.caseId === file.id && receipt.sample === id && receipt.ref === s.waits?.ref && (
          <Note tone="ok">
            <div className="button-row" role="status" data-testid="withdrawn-handoff">
              样本 {id} 已撤回 {receipt.prior} 的交接方向，当前方向未知。撤回记录
              <Refs ids={[receipt.ref]} />
            </div>
          </Note>
        )}
        {file.replay ? (
          <Note tone="attention">这是教学材料，没有对应本机原件。手工记录也只适用于本次合成练习。</Note>
        ) : (
          <>
            <div className="manual-location">
              <div className="inline">
                <input
                  key={s.id}
                  className="mono"
                  aria-label="原件路径"
                  value={s.file.path}
                  readOnly
                  onFocus={(e) => e.currentTarget.select()}
                />
                <Button
                  size="sm"
                  icon={FolderOpen}
                  disabled={busy}
                  onClick={() => send({ op: 'locate', sample: id })}
                >
                  定位原件
                </Button>
              </div>
              <p className="body-desc">
                在 WinDbg 选择 Open dump file 并粘贴路径。下列命令不会自动执行。联网和扩展由 WinDbg 自身设置控制。
              </p>
            </div>
            <section className="manual-identity" aria-label="本样本诊断码与参数" data-testid="manual-identity">
              <div className="button-row">
                <strong>样本 {s.id} · 第 {s.epoch} 代</strong>
                <span>诊断码 <code data-testid="manual-diagnostic">{context.code ?? '未取得'}</code></span>
                <Refs ids={[context.ref]} />
              </div>
              <dl>
                {context.args.map((value, i) => (
                  <div key={i}>
                    <dt>Arg {i + 1}</dt>
                    <dd><code data-arg={i + 1}>{value ?? '未取得'}</code></dd>
                  </div>
                ))}
              </dl>
              {context.notice && <p role="status">{context.notice}</p>}
            </section>
            <ol className="manual-checks" aria-label="外部核对清单">
              {context.checks.map((c, i) => (
                <li key={id + '-' + i}>
                  <input
                    readOnly
                    value={c.query}
                    aria-label={'第 ' + (i + 1) + ' 条命令'}
                    className="mono"
                    onFocus={(e) => e.currentTarget.select()}
                  />
                  <span>
                    {c.parameter && <b>Arg {c.parameter} · </b>}
                    {c.purpose}
                  </span>
                </li>
              ))}
            </ol>
          </>
        )}
        <Field label="原始记录与观察" desc="保存到此案件。模型默认看不到原始回填内容。">
          <textarea
            rows={6}
            spellCheck={false}
            maxLength={262144}
            placeholder="粘贴已核对的输出，注明所用命令、上下文与缺页情况…"
            value={text}
            onChange={(e) => input(e.target.value)}
          />
        </Field>
        {replayEvent ? (
          <Note>已取得合成交接事件。可保存原始观察，不能用人工标注替代或撤回该事件。</Note>
        ) : s.symbolSnapshot ? (
          <Note>当前仅保留上次符号视图。可保存原始观察，重新加载符号后再标注方向。</Note>
        ) : !!s.power?.value.irp && !modules.length && (
          <Note>此现场尚不能唯一绑定电源请求、设备和模块。可先保存原始观察，暂不标注交接方向。</Note>
        )}
        {canMark && (
          <>
            <Field
              label="为本次 IRP 交接标注方向"
              desc="只有相同操作阶段才具有可比性。请提供可核对的依据，单凭设备栈次序无法确定交接。"
            >
              <select value={state} onChange={(e) => setState(e.target.value as typeof state)}>
                <option value="">仅保存原文</option>
                <option value="queued">发送前仍在等待</option>
                <option value="forwarded">已交给下层</option>
              </select>
            </Field>
            {state && (
              <div className="form-pair">
                <Field label="本次请求所在栈层">
                  <select value={moduleId} onChange={(e) => setModule(e.target.value)}>
                    <option value="">选择模块</option>
                    {modules.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name} · 栈槽 {bindHandoff(s, m.id).slot}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="操作阶段">
                  <input
                    maxLength={64}
                    placeholder="同批样本请使用一致命名"
                    value={phase}
                    onChange={(e) => setPhase(e.target.value)}
                  />
                </Field>
              </div>
            )}
          </>
        )}
      </div>
    </Surface>
  )
}
function Trial({ initial }: { initial?: Target }) {
  const { file, scope, send, close, busy } = useCase()
  const [values, set] = useState<Omit<TrialInput, 'outcome'> & { outcome: TrialInput['outcome'] | '' }>({
    target: initial ?? scope,
    scene: '',
    build: '',
    note: '',
    runs: 1,
    outcome: ''
  })
  const submit = async () => {
    if (!values.outcome) return
    if ((await send({ op: 'trial', entry: { ...values, outcome: values.outcome } })).ok) close()
  }
  return (
    <Surface
      title="记录复测"
      icon={FlaskConical}
      onClose={close}
      sub="让没有蓝屏的试验也留下可核实的分母"
      foot={
        <>
          <Button onClick={close}>取消</Button>
          <Button
            disabled={
              busy ||
              !values.outcome ||
              !values.build.trim() ||
              !values.scene.trim() ||
              !Number.isInteger(values.runs) ||
              values.runs < 1 ||
              values.runs > 1000000
            }
            kind="solid"
            icon={Check}
            onClick={submit}
          >
            保存复测
          </Button>
        </>
      }
    >
      <div className="dialog-pad">
        <div className="form-pair">
          <Field label="关联范围">
            <select value={values.target} onChange={(e) => set({ ...values, target: e.target.value as Scope })}>
              <option value="all">全案</option>
              {file.samples.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.id} · {sampleName(s)}
                </option>
              ))}
            </select>
          </Field>
          <Field label="构建或驱动版本">
            <input
              maxLength={100}
              value={values.build}
              onChange={(e) => set({ ...values, build: e.target.value })}
            />
          </Field>
        </div>
        <Field label="场景与触发条件">
          <input
            value={values.scene}
            maxLength={128}
            placeholder="如从 S4 唤醒，连接 USB 扩展坞"
            onChange={(e) => set({ ...values, scene: e.target.value })}
          />
        </Field>
        <div className="form-pair">
          <Field label="本组结果">
            <select
              value={values.outcome}
              onChange={(e) => set({ ...values, outcome: e.target.value as typeof values.outcome })}
            >
              <option value="" disabled>
                请选择实际结果
              </option>
              <option value="pass">到达目标，未复现</option>
              <option value="crash">复现蓝屏</option>
              <option value="notReached">没有触发目标路径</option>
              <option value="missing">结果缺失</option>
            </select>
          </Field>
          <Field label="相同结果的次数">
            <input
              type="number"
              min={1}
              max={1000000}
              value={values.runs || ''}
              onChange={(e) => set({ ...values, runs: e.target.valueAsNumber || 0 })}
            />
          </Field>
        </div>
        <Field label="控制变量与备注">
          <textarea
            rows={3}
            maxLength={2048}
            value={values.note}
            onChange={(e) => set({ ...values, note: e.target.value })}
          />
        </Field>
        <Note>同一版本有多种结果时请分组填写。未复现可以调整排查优先级，不能单独证明修复。</Note>
      </div>
    </Surface>
  )
}

function Guide() {
  const { close } = useUI()
  return (
    <Surface onClose={close} title="快速指南" icon={BookOpen} size="wide" sub="一份样本看现场，多份样本找差异">
      <div className="dialog-pad guide">
        <ol>
          {[
            [
              '先看判断与缺口',
              '选择或拖入 1 – 3 份 x64 内核转储。初查在本机进行。点击 A、B 或 C 查看单份现场，点击证据编号核对原文、覆盖范围与来源。'
            ],
            [
              '带着问题继续',
              '在调查助手里选择范围。可以询问其他线程、提出反例或核对交接缺口。本机规则支持常见目标，更自由的提问可在设置里接入模型。'
            ],
            [
              '用新证据检验旧判断',
              '在符号中心补充 PDB，或用外部 WinDbg 回填。用样本对比检查同批复现，用判断历史查看每次新增或失效的证据。'
            ],
            [
              '选择交接内容',
              '预览缺陷摘要和独立 HTML。发送前确认是否需要显示模块名、版本与复测原文。原始调试记录留在本机。'
            ]
          ].map(([t, d], i) => (
            <li key={t}>
              <b>{i + 1}</b>
              <div>
                <strong>{t}</strong>
                <p>{d}</p>
              </div>
            </li>
          ))}
        </ol>
        <DemoLauncher compact />
        <Note>
          两种练习均为合成材料。实读演练执行本机 DbgEng。分别选择“选样 · 甲、乙、丙”，从 A 找对照，观察补查路径如何改变。回放练习可寻找反例，比较补查前后的 B / C 关系。
        </Note>
        <div className="key-guide">
          {[
            ['Ctrl K', '查找操作'],
            ['Ctrl O', '新建调查'],
            ['Ctrl B', '侧边栏'],
            ['Ctrl J', '调查助手'],
            ['Ctrl 1 – 7', '切换视图'],
            ['Esc', '关闭弹窗']
          ].map(([k, a]) => (
            <span key={k}>
              <kbd>{k}</kbd>
              {a}
            </span>
          ))}
        </div>
      </div>
    </Surface>
  )
}
function Palette() {
  const {
    state: { file, history, task },
    go,
    modal,
    close,
    send,
    showAgent
  } = useUI()
  const [q, change] = useState('')
  const [index, choose] = useState(0)
  const list = useRef<HTMLDivElement>(null)
  const commands = [
    ...(file
      ? pages.map((page, i) => ({
          name: destinations[page].name,
          icon: destinations[page].icon,
          key: 'Ctrl ' + (i + 1),
          run: () => go(page)
        }))
      : []),
    { name: '模型与密钥', icon: Settings2, key: 'Ctrl ,', run: () => modal('settings', 'model') },
    { name: '调试环境与 DIA', icon: SquareTerminal, key: '设置', run: () => modal('settings', 'runtime') },
    { name: '隐私与授权', icon: ShieldCheck, key: '设置', run: () => modal('settings', 'privacy') },
    { name: '历史案件', icon: LibraryBig, key: '', run: () => modal('history') },
    { name: '快速指南', icon: BookOpen, key: '', run: () => modal('guide') },
    ...(task
      ? [
          {
            name: '停止当前任务',
            icon: Unplug,
            key: '',
            run: () => {
              close()
              void send({ op: 'cancel' })
            }
          }
        ]
      : [
          {
            name: '选择转储并新建案件',
            icon: FolderOpen,
            key: 'Ctrl O',
            run: () => {
              close()
              void send({ op: 'pick', append: false })
            }
          },
          ...(file
            ? [
                { name: '记录复测', icon: FlaskConical, key: '', run: () => modal('trial') },
                { name: 'WinDbg 接管与回填', icon: FileInput, key: '', run: () => modal('manual') },
                {
                  name: '打开调查助手',
                  icon: ArrowRight,
                  key: 'Ctrl J',
                  run: () => {
                    close()
                    showAgent(true)
                  }
                },
                { name: '只读调试工具', icon: SquareTerminal, key: '', run: () => modal('tool') },
                ...(current(file)
                  ? [{ name: '导出交接报告', icon: FileUp, key: '', run: () => modal('report') }]
                  : [])
              ]
            : []),
          ...history.map((h) => ({
            name: h.title,
            icon: History,
            key: '案件 · ' + stamp(h.updated),
            run: () => send({ op: 'open', id: h.id })
          }))
        ])
  ].filter((x) => x.name.toLowerCase().includes(q.toLowerCase().trim()))
  useEffect(() => {
    list.current?.children.item(index)?.scrollIntoView({ block: 'nearest' })
  }, [index])
  return (
    <Surface title="查找操作与案件" icon={Search} onClose={close}>
      <div className="palette">
        <input
          data-autofocus
          placeholder="输入操作、页面或案件名称…"
          value={q}
          onChange={(e) => {
            choose(0)
            change(e.target.value)
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Enter') {
              e.preventDefault()
              commands[index]?.run()
            }
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault()
              choose((index + commands.length + (e.key === 'ArrowDown' ? 1 : -1)) % (commands.length || 1))
            }
          }}
        />
        <div className="scroll commands" ref={list}>
          {commands.map(({ name, icon: Icon, key, run }, i) => (
            <button key={i} onMouseMove={() => choose(i)} onClick={run} className={cn(i === index && 'active')}>
              <Icon size={16} />
              <span>{name}</span>
              <small>{key}</small>
            </button>
          ))}
          {!commands.length && <Empty title="没有匹配的操作" detail="请尝试更短的关键词" />}
        </div>
      </div>
    </Surface>
  )
}
function HistoryView() {
  const { state, close } = useUI()
  const [q, change] = useState('')
  const query = q.trim()
  // 没有精确编号绝不把多个案件的同号证据混作同一条。
  const lookup = query.match(/^KDA-([a-f0-9]{12})(?:[\s·/]+(E\d{3,8}))?$/i)
  const rows = state.history.filter((r) =>
    lookup
      ? handoffId(r.id) === 'KDA-' + lookup[1]!.toUpperCase()
      : [r.title, r.summary, handoffId(r.id), ...r.codes].join(' ').toLowerCase().includes(query.toLowerCase())
  )
  const ref = rows.length === 1 ? lookup?.[2]?.toUpperCase() : undefined
  return (
    <Surface
      title="历史案件"
      icon={LibraryBig}
      sub={'本机 · ' + state.history.length + ' 个案件'}
      size="wide"
      onClose={close}
    >
      <div className="dialog-pad history-view">
        <input
          type="search"
          data-autofocus
          aria-label="搜索历史案件"
          placeholder="案件名、停止码、交接编号，或编号加记录号…"
          value={q}
          onChange={(e) => change(e.target.value)}
        />
        {state.locked > 0 && <Note tone="attention">{state.locked} 个案件暂时无法解锁，已保留数据。</Note>}
        {rows.length ? (
          <CaseList rows={rows} showId evidence={ref} />
        ) : (
          <Empty
            icon={Files}
            title={q ? '没有匹配的案件' : '还没有案件'}
            detail={q ? '请尝试其他名称或停止码。' : '开始调查后，可从这里继续上次的工作。'}
          />
        )}
      </div>
    </Surface>
  )
}
function Rename() {
  const { file, busy, close, send } = useCase()
  const [title, update] = useState(file.title)
  const submit = () => {
    if (title.trim() && !busy) void send({ op: 'rename', title })
  }
  return (
    <Surface
      title="重命名案件"
      onClose={close}
      icon={Pencil}
      size="small"
      foot={
        <>
          <Button onClick={close}>取消</Button>
          <Button kind="solid" onClick={submit} disabled={!title.trim() || busy}>
            保存
          </Button>
        </>
      }
    >
      <div className="dialog-pad">
        <Field label="案件名称">
          <input
            data-autofocus
            onFocus={(e) => e.currentTarget.select()}
            maxLength={80}
            value={title}
            onChange={(e) => update(e.target.value)}
            onKeyDown={(e) => {
              if (!e.nativeEvent.isComposing && e.key === 'Enter') {
                e.preventDefault()
                submit()
              }
            }}
          />
        </Field>
      </div>
    </Surface>
  )
}
export function Dialog({
  spec,
  files,
  onDrop
}: {
  spec: DialogSpec
  files?: File[]
  onDrop: (files: File[], append: boolean) => void
}) {
  const { close, state, send } = useUI()
  const { name, value, target } = spec
  if (name === 'history') return <HistoryView />
  if (name === 'palette') return <Palette />
  if (name === 'guide') return <Guide />
  if (name === 'settings') return <Settings initial={value} />
  if (name === 'delete' && value) {
    const r = state.history.find((h) => h.id === value)
    if (!r) return null
    return (
      <Surface
        title="移除本地案件"
        icon={Trash2}
        onClose={close}
        size="small"
        foot={
          <>
            <Button onClick={close}>取消</Button>
            <Button kind="danger" disabled={!!state.task} onClick={() => send({ op: 'remove', id: value })}>
              确认移除
            </Button>
          </>
        }
      >
        <div className="dialog-pad">
          <h3>{r.title}</h3>
          <p>
            移除本案判断、调查对话、原文和授权记录，无法撤销。
            {r.lab
              ? '本机会一并移除由程序生成且身份仍可核实的合成转储，已导出的报告保持不变。'
              : '原件、缓存和已导出的报告保持不变。'}
          </p>
        </div>
      </Surface>
    )
  }
  if (!state.file) return null
  if (name === 'add' && files) {
    const append = !state.file.replay && !state.file.lab && state.file.samples.length + files.length <= 3
    return (
      <Surface
        title="导入转储"
        onClose={close}
        icon={FileInput}
        size="small"
        foot={
          <>
            <Button onClick={close}>取消</Button>
            <Button kind={append ? 'border' : 'solid'} onClick={() => onDrop(files, false)}>
              新建案件
            </Button>
            {append && (
              <Button kind="solid" onClick={() => onDrop(files, true)}>
                追加到当前案件
              </Button>
            )}
          </>
        }
      >
        <div className="dialog-pad">
          <p>{files.map((f) => f.name).join('、')}</p>
          <Note>{append ? '可在现有判断上继续查证。' : '当前为合成练习或合计超过三份样本，请新建案件。'}</Note>
        </div>
      </Surface>
    )
  }
  if (name === 'rename') return <Rename />
  if (name === 'revision') return <RevisionDiff initial={Number(value)} />
  if (name === 'tool') return <ToolView moduleId={value} target={target} />
  if (name === 'module') return <ModuleView id={value} target={target} />
  if (name === 'manual') return <Manual initial={target} />
  if (name === 'trial') return <Trial initial={target} />
  if (name === 'report') return <Report />
  return null
}
