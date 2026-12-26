import { useState } from 'react'
import {
  Activity,
  ArrowRight,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Cpu,
  FileInput,
  FlaskConical,
  GitCompareArrows,
  History,
  ListTree,
  Network,
  Plus,
  RefreshCw,
  ScanSearch,
  Search,
  Split,
  SquareTerminal,
  Target as TargetIcon
} from 'lucide-react'
import { compareHandoff, handoff } from '../../shared/v2/handoff'
import { framePosition, idDisplay, stackChoice, threadMatches } from '../../shared/v2/stack'
import {
  canFaultDetails,
  isInPage,
  nullExecution,
  powerThreadVerified,
  threadLabel
} from '../../shared/v2/operation'
import { observationView } from '../../shared/v2/module-record'
import { diagnostic } from '../../shared/v2/live'
import { pageCheck, failedPageAttempt } from '../../shared/v2/inpage'
import { peerPrompt, pagePrompt, peerLab } from '../../shared/v2/lab'
import { accessText, exceptionName, pdoText, pnpTimeout, threadText } from '../../shared/v2/scene'
import { RequestLayer, AccessFacts, PowerFacts, operationFacts } from './Operation'
import { argumentLabels } from '../../shared/bugcheck'
import {
  displayAddress,
  pairNames,
  roleNames,
  stopCode,
  strengthNames,
  type Evidence,
  type Finding,
  type Pair,
  type Sample
} from '../../shared/v2/case'
import {
  Badge,
  Block,
  Button,
  cn,
  pairTones,
  Empty,
  Hint,
  Note,
  onlyPair,
  PairBadge,
  Refs,
  sampleName,
  sampleType,
  stamp,
  StrengthBadge,
  useCase
} from './common'
import { firstPair, priority } from '../../shared/v2/pair-order'
export { firstPair, priority }
const outcome = (s: Sample) => {
  const link = handoff(s)
  if (link.status === 'unbound') return '标注待复核'
  if (link.status === 'linked' && link.wait)
    return (
      (link.wait.origin === 'manual' ? '人工 · ' : '') +
      (link.wait.state === 'queued' ? '发送前排队' : '已交给下层')
    )
  if (link.status === 'unknown') return '交接区间缺失'
  return s.power?.value.subtype === 3 ? '交接尚未核实' : '—'
}

// 仅重排判断当时实际引用的记录，避免后续补查倒灌历史版本。
function focusRefs(p: Pair, evidence: Evidence[]) {
  const byId = new Map(evidence.map((e) => [e.id, e]))
  const priority = (id: string) => {
    const op = byId.get(id)?.op ?? ''
    if (op === 'hash') return p.kind === 'duplicate' ? 0 : 5
    if (op === 'wait' || op === 'manual' || op === 'powerDetails' || op === 'faultDetails') return 1
    if (op === 'fault' || op === 'power') return 2
    return 4
  }
  return [...p.refs].sort((a, b) => priority(a) - priority(b))
}
function NextStep({ text, refs }: { text: string; refs: string[] }) {
  return (
    <div className="next-step">
      <span>
        <ArrowRight size={16} />
        下一步
      </span>
      <p>{text}</p>
      <Refs ids={refs} limit={2} />
    </div>
  )
}

function PairTitle({ p }: { p: Pair }) {
  return (
    <span className="pair-title">
      <Badge id={p.left} />
      <span>/</span>
      <Badge id={p.right} />
    </span>
  )
}
function TrialLinks({ pair }: { pair: Pair }) {
  const { busy, modal } = useCase()
  return (
    <div className="inline wrap trial-per-target">
      <FlaskConical size={14} />
      <span>分组复测</span>
      {[pair.left, pair.right].map((id) => (
        <Button key={id} size="sm" disabled={busy} kind="soft" onClick={() => modal('trial', undefined, id)}>
          记录 {id}
        </Button>
      ))}
    </div>
  )
}
function JudgmentHead({ pair, pairs }: { pair: Pair; pairs: Pair[] }) {
  const { file, judgment, go, question, busy } = useCase()
  const title = {
    separate: '已发现反例，建议分开复现',
    joint: '优先合查共同的等待条件',
    similar: '异常特征相似，暂缓合并',
    duplicate: '发现重复文件',
    unknown: '暂时无法判断是否同一缺陷'
  }[pair.kind]
  const condition =
    pair.kind === 'separate'
      ? 'bad'
      : pair.kind === 'joint'
        ? 'ok'
        : pair.kind === 'duplicate'
          ? 'info'
          : 'attention'
  const sameStop = new Set(file.samples.map((s) => s.open?.value.code)).size === 1
  const lead = sameStop ? judgment?.findings[0] : undefined
  const peers = peerLab(file.lab)
  const hasLive = file.samples.some((s) => diagnostic(s.open?.value.code))
  const pendingIO = file.samples.some(
    (s) => isInPage(s) && canFaultDetails(s) && !s.fault?.value.detailed && !failedPageAttempt(file, s)
  )
  const directed = file.turns
    .findLast((t) => t.endVersion === judgment?.version && t.hypotheses.some((h) => h.position))
    ?.hypotheses.find((h) => h.position)?.position
  const differentPair =
    directed && ![pair.left + pair.right, pair.right + pair.left].includes(directed.anchor + directed.peer)
  const targets = file.lab === 'access-v1' && file.samples.some((s) => !s.fault?.value.detailed)
  return (
    <div className="finding-header">
      <div className="inline">
        <Hint icon={pair.kind === 'separate' ? Split : GitCompareArrows} tone={condition}>
          联合判断
        </Hint>
        <button className="link quiet" onClick={() => go('versions')}>
          v{judgment?.version} · {judgment && stamp(judgment.at)} <ChevronRight size={13} />
        </button>
        <div className="grow" />
        {lead && <span className="stop-pill mono">{lead.code}</span>}
      </div>
      <h1>{title}</h1>
      <p className="lead">
        <strong>
          {pair.left} / {pair.right}
        </strong>
        　{pair.reason}
        {differentPair
          ? ' ' + directed.anchor + ' / ' + directed.peer + ' 另有访问位置线索，见下方定向对照。'
          : pairs.some((p) => p !== pair && p.kind === 'unknown') && ' 其余证据不足的样本单独保留。'}
      </p>
      <div className="inline header-actions">
        <Button kind="soft" size="sm" icon={Network} onClick={() => go('graph', 'all')}>
          查看证据图谱
        </Button>
        {pair.kind === 'separate' ? (
          <TrialLinks pair={pair} />
        ) : pair.kind === 'duplicate' ? (
          <Button size="sm" icon={GitCompareArrows} onClick={() => go('compare', 'all', pair.left + pair.right)}>
            核对两份指纹
          </Button>
        ) : (
          <Button
            size="sm"
            icon={ScanSearch}
            disabled={busy}
            data-testid={peers ? 'peer-from-a' : pendingIO ? 'io-review' : undefined}
            onClick={() =>
              question(
                peers
                  ? peerPrompt('A')
                  : pendingIO
                    ? pagePrompt
                    : targets
                      ? '请补查这两份转储的访问目标'
                      : hasLive
                        ? '比较这些转储的采集方式与现场证据'
                        : '请寻找能推翻这几次蓝屏属于同一缺陷的证据',
                'all'
              )
            }
          >
            {peers
              ? '从 A 找对照'
              : pendingIO
                ? '核对下层 I/O 状态'
                : targets
                  ? '补查访问目标'
                  : file.samples.length > 2
                    ? '全案寻找反例'
                    : '寻找反例'}
          </Button>
        )}
        <div className="grow" />
        <Refs ids={focusRefs(pair, file.evidence)} limit={3} />
      </div>
    </div>
  )
}
function PairRows({ pairs, historical = false }: { pairs: Pair[]; historical?: boolean }) {
  const { go, file } = useCase()
  return (
    <div className="pair-rows">
      {[...pairs]
        .sort((a, b) => priority[a.kind] - priority[b.kind])
        .map((p) => (
          <div className="pair-row" key={p.left + p.right}>
            <button
              className="link"
              title={historical ? '打开这两个样本的当前对比' : '查看样本对比'}
              aria-label={'对比样本 ' + p.left + ' / ' + p.right}
              onClick={() => go('compare', 'all', p.left + p.right)}
            >
              <PairTitle p={p} />
            </button>
            <div>
              <PairBadge kind={p.kind} />
            </div>
            <div>
              <p>{p.reason}</p>
              <Refs ids={focusRefs(p, file.evidence)} limit={3} />
            </div>
          </div>
        ))}
    </div>
  )
}
// 同一版证据下，两次位置核验分行显示。没有可核对的反向位置时不绘制连接。
function PositionCheck() {
  const { file, judgment, go } = useCase()
  const turn = file.turns.findLast(
    (t) => t.endVersion === judgment?.version && t.hypotheses.some((h) => h.position)
  )
  const h = turn?.hypotheses.find((h) => h.position)
  if (!h?.position) return null
  const { anchor, peer, kind, rva, predicted, faultRefs } = h.position
  const a = file.samples.find((s) => s.id === anchor),
    b = file.samples.find((s) => s.id === peer)
  if (
    !a ||
    !b ||
    a.fault?.ref !== faultRefs[0] ||
    b.fault?.ref !== faultRefs[1] ||
    a.symbolSnapshot ||
    b.symbolSnapshot
  )
    return null
  const low = kind === 'low',
    ok = h.verdict === 'supported',
    bad = h.verdict === 'challenged'
  const pair = [anchor, peer].sort().join('')
  const label = { supported: '位置相符', challenged: '发现反例', open: '等待补查', blocked: '缺少证据' }[h.verdict]
  const line = (from: string, to: string, offset: string, verified: boolean) => (
    <div className="position-line">
      <span>{from}</span>
      <span className={cn('position-mid mono', verified && 'aligned', !verified && bad && 'different')}>
        {verified ? offset : label}
      </span>
      <span>{to}</span>
    </div>
  )
  return (
    <Block
      icon={ScanSearch}
      title="定向对照"
      tail={
        <Button size="sm" kind="ghost" onClick={() => go('compare', 'all', pair)}>
          并排查看 {anchor} / {peer}
          <ArrowUpRight size={14} />
        </Button>
      }
    >
      <div className="position-proof" data-testid="position-check">
        {line(anchor + (low ? ' 故障指令' : ' 访问目标'), peer + ' 故障指令', 'RVA ' + rva, true)}
        {line(
          anchor + (low ? ' 访问目标' : ' 故障指令'),
          peer + ' 访问目标',
          (low ? '低地址 ' : 'RVA ') + predicted,
          ok
        )}
        <div className="inline wrap">
          <p className="grow">
            {ok ? '位置相符，不足以判定同一缺陷。' : bad ? '对照的目标不同，原位置假设受到反驳。' : h.prediction}
          </p>
          <Refs ids={[...faultRefs, ...h.support, ...h.against]} limit={2} />
        </div>
      </div>
    </Block>
  )
}
function MultiOverview({ pairs }: { pairs: Pair[] }) {
  const { file, judgment, go, select } = useCase()
  const primary = firstPair(pairs)!
  return (
    <>
      <JudgmentHead pair={primary} pairs={pairs} />
      <PositionCheck />
      <Block
        title="故障现场"
        icon={Activity}
        tail={
          <Button kind="ghost" size="sm" onClick={() => go('compare', 'all')}>
            并排对比 <ArrowUpRight size={14} />
          </Button>
        }
      >
        <div className="scene-list">
          {file.samples.map((s) => {
            const f = judgment?.findings.find((f) => f.target === s.id)
            const c = f?.candidates.find((c) => c.role !== 'observer') ?? f?.candidates[0]
            const p = s.power?.value.subtype === 3
            const facts = operationFacts(observationView(file, s))
            return (
              <button className="scene-row" onClick={() => select(s.id)} key={s.id}>
                <Badge id={s.id} />
                <div className="scene-id">
                  <strong>{sampleName(s)}</strong>
                  <small>
                    {sampleType(s)}转储 · {f?.code}
                  </small>
                </div>
                <div>
                  <span className="mono">{c?.name ?? '未定位'}</span>
                  <small>
                    {c ? roleNames[c.role] : '无可核实模块'}
                    {c?.version ? ' · ' + c.version : ''}
                    {facts.state && <strong className="info">{' · 目标 ' + facts.state}</strong>}
                  </small>
                </div>
                <div className="scene-outcome">
                  {p ? (
                    <Hint
                      tone={
                        handoff(s).status === 'linked'
                          ? s.waits?.value.state === 'queued'
                            ? 'purple'
                            : 'info'
                          : s.waits
                            ? 'attention'
                            : 'neutral'
                      }
                    >
                      {outcome(s)}
                    </Hint>
                  ) : (
                    f && <StrengthBadge value={f.level} />
                  )}
                  {s.status === 'partial' && <small>部分可读</small>}
                </div>
                <ChevronRight size={15} />
              </button>
            )
          })}
        </div>
      </Block>
      <Block title="逐对核验" icon={GitCompareArrows} tail={<small>不因共同加载而合并</small>}>
        <PairRows pairs={pairs} />
      </Block>
      <NextStep text={primary.next} refs={focusRefs(primary, file.evidence)} />
      <ChangeLog />
    </>
  )
}

function ChangeLog() {
  const { file, go, judgment } = useCase()
  if (!judgment || file.judgments.length < 2) return null
  return (
    <Block
      title="本次判断的变化"
      icon={History}
      tail={
        <Button size="sm" kind="ghost" onClick={() => go('versions')}>
          所有版本 <ChevronRight size={14} />
        </Button>
      }
    >
      <ul className="bullets">
        {judgment.changes.map((text, i) => (
          <li key={i}>{text}</li>
        ))}
      </ul>
    </Block>
  )
}
function CandidateTable({ row }: { row: Finding }) {
  const { modal, question, busy, sample } = useCase()
  const [selected, choose] = useState(0)
  if (diagnostic(sample?.open?.value.code))
    return (
      <Note tone="info">
        这份快照保留了采集时的线程和模块。请对照事件与设备时间线，再从下方调用栈追查相关路径。
      </Note>
    )
  if (!row.candidates.length)
    return <Note tone="attention">现有证据不足以点名具体模块。缺页或映像边界不清都可能导致这一结果。</Note>
  return (
    <div className="candidates">
      {row.candidates.map((c, i) => (
        <div className={cn('candidate', i === selected && 'selected')} key={c.name + i}>
          <button
            className="candidate-title"
            aria-expanded={i === selected}
            onClick={() => choose(i === selected ? -1 : i)}
          >
            <span className="rank">{String(i + 1).padStart(2, '0')}</span>
            <strong className="mono">{c.name}</strong>
            <span className="version mono">{c.version ?? '版本未知'}</span>
            <span>{roleNames[c.role]}</span>
            <StrengthBadge value={c.level} />
            {i === selected ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
          </button>
          {i === selected && (
            <div className="candidate-facts">
              <div>
                <b className="ok">支持</b>
                <p>{c.reason}</p>
              </div>
              <div>
                <b className="attention">保留</b>
                <p>{c.against}</p>
              </div>
              {c.next !== row.next && (
                <div>
                  <b>验证</b>
                  <p>{c.next}</p>
                </div>
              )}
              <div className="inline wrap">
                <Refs ids={c.refs} />
                <div className="grow" />
                {c.moduleId && /^[a-z0-9_+.-]{1,200}\.(sys|dll|exe)$/i.test(c.name) && (
                  <button
                    className="link"
                    disabled={busy || !!sample.symbolSnapshot}
                    title="先填入问题，可修改范围和内容后再发送"
                    onClick={() =>
                      question('请核实 ' + c.name + ' 在异常中的作用。它可能只是受害者吗？', row.target, true)
                    }
                  >
                    <ScanSearch size={14} /> 追问此模块
                  </button>
                )}
                {c.moduleId && (
                  <button className="link" onClick={() => modal('module', c.moduleId, row.target)}>
                    模块详情 <ArrowUpRight size={14} />
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      ))}
    </div>
  )
}
function Scene({ s }: { s: Sample }) {
  const f = s.fault?.value
  const location = f && !nullExecution(s) ? framePosition(s, f) : undefined
  const p = s.power?.value
  const base = s.open!.value
  const labels = argumentLabels(stopCode(base.code), base.args[0])
  const timeout = pnpTimeout(s)
  const state = (item?: string) => (item === 'match' ? '吻合' : item === 'mismatch' ? '冲突' : '未核实')
  return (
    <>
      <div className="machine-brief">
        <span>{sampleType(s)}转储</span>
        <span>x64 · Build {base.build}</span>
        <span>{base.processors} 个逻辑处理器</span>
        <span>{base.loaded} 个已加载模块</span>
      </div>
      <div className="facts-grid">
        {base.args.map((arg, i) => (
          <div key={i}>
            <small>
              Arg {i + 1}　{labels[i] === '持锁线程' ? '持锁线程指针' : labels[i]}
            </small>
            <strong className="mono">
              {displayAddress(arg)}
              {i === 1 && timeout && <span className="timeout-seconds">　{timeout}</span>}
            </strong>
          </div>
        ))}
      </div>
      {p && s.power && (
        <div className="power-context">
          <div className="inline">
            <b>
              {p.subtype === 3 ? '阻塞 IRP' : powerThreadVerified(s) ? 'PnP 持锁线程' : '线程指针 · 第 3 参数'}
            </b>
            <span className="mono">{displayAddress(p.irp ?? p.blockedThread)}</span>
            <div className="grow" />
            <Refs ids={[s.power.ref]} />
          </div>
          {p.layers.map((l, i) => (
            <RequestLayer key={i} layer={l} s={s} />
          ))}
          <PowerFacts s={s} />
          {s.waits && (
            <Note tone={s.waits.value.state === 'unknown' ? 'attention' : 'info'}>
              {handoff(s).status === 'unbound'
                ? '原标注不能再匹配当前请求和栈层，请手工复核。'
                : s.waits.value.basis}{' '}
              <Refs ids={[s.waits.ref]} />
            </Note>
          )}
        </div>
      )}
      {f && s.fault && (
        <div className="power-context">
          <div className="inline">
            <b>{nullExecution(s) ? '零地址执行' : '指令地址'}</b>
            <span className="mono">{displayAddress(f.ip)}</span>
            {f.mnemonic && <Hint>{f.mnemonic}</Hint>}
            <div className="grow" />
            <Refs ids={[s.fault.ref]} />
          </div>
          <dl className="compact-facts">
            {location && (
              <>
                <dt>映像定位</dt>
                <dd data-testid="scene-location">
                  <span className="mono">{location.label}</span>
                  {location.note && <small> · {location.note}</small>}
                  {location.relative && <span className="mono"> · {location.relative}</span>}
                  {location.moduleId && <Refs ids={[s.moduleRefs[location.moduleId]]} />}
                </dd>
              </>
            )}
            {f.exceptionRecord && (
              <>
                <dt>异常记录</dt>
                <dd>
                  {state(f.exceptionRecord)} · {displayAddress(f.exceptionAddress)}
                </dd>
              </>
            )}
            {f.contextIP && (
              <>
                <dt>保存的 RIP</dt>
                <dd>
                  {state(f.contextIP)} · {displayAddress(f.savedIP)}
                </dd>
              </>
            )}
            {f.exceptionCode && (
              <>
                <dt>异常代码</dt>
                <dd>
                  {f.exceptionCode}
                  {exceptionName(f.exceptionCode) && <small> · {exceptionName(f.exceptionCode)?.name}</small>}
                </dd>
              </>
            )}
            {f.access && accessText(s)?.state !== 'missing' && (
              <>
                <dt>访问</dt>
                <dd>
                  {{ read: '读', write: '写', execute: '执行' }[f.access]} · {displayAddress(f.accessAddress)}
                </dd>
              </>
            )}
          </dl>
          <AccessFacts s={s} />
        </div>
      )}
    </>
  )
}
export function StackView({ s }: { s: Sample }) {
  const { send, busy, modal, raw, file } = useCase()
  s = observationView(file, s)
  const [id, setId] = useState('')
  const [filter, search] = useState('')
  const [showAddresses, addresses] = useState(false)
  const { selected, labels, missing } = stackChoice(s, id)
  const source = file.evidence.find((e) => e.id === selected?.ref)
  const pages = s.threads?.value
  const threads = pages?.threads.filter((t) => threadMatches(t, filter))
  const [limit, setLimit] = useState(12)
  const classes =
    pages?.scope === 'current_only'
      ? '仅当前线程'
      : pages?.scope === 'known_only'
        ? '仅已知线程'
        : pages?.scope === 'unavailable'
          ? '线程页不可用'
          : '已读取 ' + (pages?.threads.length ?? 0) + ' / ' + (pages?.total ?? 0)
  const query = (offset?: number) => send({ op: 'tool', action: { sample: s.id, op: 'threads', offset } })
  return (
    <Block
      title="调用栈与线程"
      icon={ListTree}
      tail={
        <Button size="sm" kind="ghost" disabled={busy || !!s.symbolSnapshot} icon={Search} onClick={() => query()}>
          {pages ? '重新枚举' : '枚举线程'}
        </Button>
      }
    >
      {missing && <Note tone="attention">未取得{missing}的可用栈帧。其他调用栈不能代替这一现场。</Note>}
      {selected ? (
        <>
          <div className="inline wrap stack-picker">
            <div className="segmented">
              {s.stacks
                .filter((st) => st.value.frames.length)
                .map((st) => (
                  <button
                    key={st.ref}
                    className={selected.ref === st.ref ? 'selected' : ''}
                    onClick={() => {
                      setId(st.ref)
                      setLimit(12)
                    }}
                  >
                    {labels(st.value.threadId)}
                  </button>
                ))}
            </div>
            <Refs ids={[selected.ref]} />
            <div className="grow" />
            <button className="link" aria-pressed={showAddresses} onClick={() => addresses(!showAddresses)}>
              {showAddresses ? '收起栈指针' : '栈指针与返回地址'}
            </button>
          </div>
          <div className="stack-frame-list">
            {selected.value.frames.slice(0, limit).map((f) => {
              const position = framePosition(s, f)
              return (
                <button
                  className="stack-frame"
                  key={f.index}
                  title={position.relative ?? f.ip}
                  onClick={() =>
                    position.moduleId ? modal('module', position.moduleId, s.id) : raw(selected.ref)
                  }
                >
                  <span>{f.index.toString(16).padStart(2, '0')}</span>
                  <span className="mono">{displayAddress(f.ip)}</span>
                  <strong className="mono">
                    {position.label}
                    {position.note && <small>{position.note}</small>}
                  </strong>
                  <ArrowUpRight size={13} />
                  {showAddresses && (
                    <span className="stack-addresses">
                      SP {displayAddress(f.stack)}　　 返回地址 {displayAddress(f.returnAddress)}
                    </span>
                  )}
                </button>
              )
            })}
            {selected.value.frames.length > limit && (
              <Button size="sm" kind="ghost" onClick={() => setLimit(limit + 32)}>
                展开后续帧
              </Button>
            )}
            {(selected.value.truncated ||
              source?.coverage !== 'complete' ||
              selected.value.frames.length === 1) && (
              <small>
                {selected.value.truncated
                  ? '调用栈已截断。'
                  : selected.value.frames.length === 1
                    ? '仅取得一帧。'
                    : '调用栈仅部分可读。'}
                仍可能有其他调用者。
              </small>
            )}
          </div>
        </>
      ) : (
        <p className="quiet">没有可显示的栈帧。可在调试记录中检查缺失原因。</p>
      )}
      {pages && (
        <div className="threads-list">
          <div className="inline">
            <b>{classes}</b>
            <Refs ids={[s.threads!.ref]} />
            <div className="grow" />
            {pages.threads.length > 0 && (
              <input
                type="search"
                aria-label="筛选已读线程"
                placeholder="对象地址或 pid:4"
                value={filter}
                onChange={(e) => search(e.target.value)}
              />
            )}
            {pages.nextOffset !== null && (
              <Button size="sm" disabled={busy || !!s.symbolSnapshot} onClick={() => query(pages.nextOffset!)}>
                下一页
              </Button>
            )}
          </div>
          <div className="thread-scroll scroll">
            {threads?.map((t) => (
              <div key={t.id} className="thread-row">
                <button
                  className="link mono"
                  title="查看该线程所在的原始页"
                  onClick={() => raw(s.threadRefs?.[t.id] ?? s.threads!.ref)}
                >
                  {t.id}
                </button>
                <div>
                  <span className="mono">{displayAddress(t.address)}</span>
                  {t.process && (
                    <small title="进程对象" className="mono">
                      进程 {displayAddress(t.process)}
                    </small>
                  )}
                  {(t.pid || t.tid) && (
                    <small className="mono">
                      PID {idDisplay(t.pid)} · TID {idDisplay(t.tid)}
                    </small>
                  )}
                </div>
                <span>
                  {t.id === s.power?.value.threadId && powerThreadVerified(s)
                    ? labels(t.id).split(' · ')[0] + ' · '
                    : ''}
                  {t.current ? '当前 · ' : ''}
                  {threadLabel(t.state, t.waitReason) ?? '状态未知'}
                </span>
                <Button
                  size="xs"
                  kind="ghost"
                  disabled={busy || !!s.symbolSnapshot}
                  onClick={async () => {
                    const r = await send({ op: 'tool', action: { sample: s.id, op: 'stack', threadId: t.id } })
                    if (r.ok && r.ref) {
                      setId(r.ref)
                      setLimit(12)
                    }
                  }}
                >
                  取栈 <ChevronRight size={13} />
                </Button>
              </div>
            ))}
            {!!filter && !threads?.length && <small>当前已读页中无匹配的线程。</small>}
          </div>
        </div>
      )}
    </Block>
  )
}

function SingleOverview({ row, s }: { row: Finding; s: Sample }) {
  const { send, modal, go, busy, file, raw, question } = useCase()
  const gaps = s.coverageRefs ?? []
  if (!s.open)
    return (
      <Empty
        icon={CircleAlert}
        title="这个样本未完成初查"
        detail={s.error ?? '等待读取转储。'}
        action={
          <div className="inline">
            {!file.replay && (
              <Button icon={RefreshCw} disabled={busy} onClick={() => send({ op: 'retry', sample: s.id })}>
                重新调查
              </Button>
            )}
            <Button onClick={() => go('records', s.id)}>查看记录</Button>
          </div>
        }
      />
    )
  return (
    <>
      <div className="finding-header">
        <div className="inline wrap">
          <span className="stop-pill mono">{row.code}</span>
          <span className="stop-name mono">{diagnostic(s.open.value.code)?.name ?? row.name}</span>
          <div className="grow" />
          {s.status === 'partial' && (
            <button
              type="button"
              className="link coverage-link"
              title="核对本次初查或重载中未取得完整结果的调试记录"
              data-testid="baseline-gaps"
              onClick={() => (gaps.length ? raw(gaps.join(',')) : go('records', s.id))}
            >
              <CircleAlert size={13} /> 部分可读{gaps.length ? ' · ' + gaps.length + ' 条受限' : ''}
              <ChevronRight size={12} />
            </button>
          )}
          <StrengthBadge value={row.level} />
        </div>
        <h1>{row.headline}</h1>
        <p className="lead">{row.summary}</p>
        <div className="inline header-actions">
          <Button size="sm" kind="soft" icon={Network} onClick={() => go('graph', s.id)}>
            追踪证据
          </Button>
          {!file.replay &&
            file.samples.length >= 2 &&
            canFaultDetails(s) &&
            !isInPage(s) &&
            file.samples.some((t) => t !== s && canFaultDetails(t) && !isInPage(t)) && (
              <Button
                size="sm"
                icon={ScanSearch}
                disabled={busy}
                onClick={() => question(peerPrompt(s.id), 'all', true)}
              >
                全案找对照
              </Button>
            )}
          {!file.replay && (
            <Button size="sm" icon={SquareTerminal} onClick={() => modal('manual', undefined, s.id)}>
              WinDbg 接管
            </Button>
          )}
          <div className="grow" />
          <Refs ids={row.refs} limit={3} />
        </div>
      </div>
      {s.error && (
        <Note tone="attention">
          {s.error}{' '}
          <button className="link" disabled={busy} onClick={() => send({ op: 'retry', sample: s.id })}>
            重试
          </button>
        </Note>
      )}
      <Block
        title={diagnostic(s.open.value.code) ? '采集边界' : '驱动核查顺序'}
        icon={TargetIcon}
        tail={<small>{diagnostic(s.open.value.code) ? '先核实系统事件时间线' : '按现场证据排序，责任待查'}</small>}
      >
        <CandidateTable key={s.id} row={row} />
      </Block>
      <NextStep text={row.next} refs={row.refs} />
      <Block title="故障现场" icon={Cpu} tail={<Refs ids={[s.open.ref]} />}>
        <Scene s={s} />
      </Block>
      <StackView s={s} key={s.id + ':' + s.epoch} />
      {row.gaps.length > 0 && (
        <Block
          title="尚未确定"
          icon={CircleAlert}
          tail={
            <Button size="sm" kind="ghost" onClick={() => go('symbols', s.id)}>
              核对符号 <ArrowUpRight size={13} />
            </Button>
          }
        >
          <ul className="bullets">
            {row.gaps.map((g, i) => (
              <li key={i}>{g}</li>
            ))}
          </ul>
        </Block>
      )}
      <ChangeLog />
    </>
  )
}
export function Overview() {
  const { file, scope, sample, judgment, state } = useCase()
  const active =
    state.early?.find((f) => f.target === sample.id) ?? judgment?.findings.find((f) => f.target === sample.id)
  if (!active || !sample)
    return (
      <Empty icon={ScanSearch} title="核对故障现场" detail={state.task?.label ?? '本案还没有可用的初查记录。'} />
    )
  return (
    <div className="scroll page-content" data-testid="overview">
      {scope === 'all' &&
        file.samples.length > 1 &&
        (!judgment || judgment.findings.length !== file.samples.length) &&
        state.task && (
          <Note>
            正在读取 {file.samples.length} 份样本。当前显示
            {judgment ? '前一版判断' : '样本 ' + sample.id + ' 的初步现场'}，完成后更新联合判断。
          </Note>
        )}
      {scope === 'all' && judgment && judgment.pairs.length && file.samples.length > 1 ? (
        <MultiOverview pairs={judgment.pairs} />
      ) : (
        <SingleOverview s={observationView(file, sample)} row={active} />
      )}
    </div>
  )
}
export function Compare() {
  const { file, go, judgment, send, busy, question, pairKey, setPair } = useCase()
  const [diff, setDiff] = useState(false)
  if (file.samples.length < 2 || !judgment?.pairs.length)
    return (
      <Empty
        icon={GitCompareArrows}
        title="添加第二份转储"
        detail="并排核对相同测试条件下的停止参数、模块、请求与交接证据。每个案件最多保留三份样本。"
        action={
          <Button
            disabled={busy || !!file.replay || !!file.lab}
            kind="solid"
            icon={Plus}
            onClick={() => send({ op: 'pick', append: true })}
          >
            向本案添加样本
          </Button>
        }
      />
    )
  const currentPair = judgment.pairs.find((p) => p.left + p.right === pairKey) ?? firstPair(judgment.pairs)!
  const pairs = [...judgment.pairs].sort((a, b) => priority[a.kind] - priority[b.kind])
  const samples = file.samples.map((s) => observationView(file, s))
  const pairSamples = samples.filter((s) => s.id === currentPair.left || s.id === currentPair.right)
  const subjects = [...pairSamples, ...samples.filter((s) => !pairSamples.includes(s))]
  const hand = compareHandoff(pairSamples[0]!, pairSamples[1]!)
  const anyHandoff = pairSamples.some((s) => s.waits?.value.state && s.waits.value.state !== 'unknown')
  const cells = subjects.map((s) => {
    const f = judgment.findings.find((f) => f.target === s.id)
    const lead = f?.candidates.find((c) => c.role !== 'observer') ?? f?.candidates[0]
    const fault = s.fault?.value
    const power = s.power?.value
    const facts = operationFacts(s)
    const io = pageCheck(s)
    const location = fault && framePosition(s, fault)
    const normalized = location && (location.moduleId
      ? location.relative ?? location.label
      : location.recomputed ? '相对地址冲突，需复核' : '未核实映像位置')
    const image = lead?.moduleId ? s.modules.find((m) => m.id === lead.moduleId) : undefined
    const rows: [string, string | number | undefined, string | undefined][] = [
      [subjects.some((v) => diagnostic(v.open?.value.code)) ? '诊断码' : '停止码', f?.code, s.open?.ref],
      ['电源子型', power?.subtype, s.power?.ref],
      ['电源操作', facts.operation, s.power?.ref],
      ['目标状态', facts.state, s.power?.ref],
      ['PDO 设备核验', power?.pdoCheck ? pdoText(s)?.label : undefined, s.power?.ref],
      ['线程对象', threadText(s)?.label, s.power?.ref],
      ['完成例程映像', facts.completion?.name, s.power?.ref],
      ['关联线程状态', facts.status, facts.thread?.refs.at(-1)],
      ['请求交接', power?.subtype === 3 ? outcome(s) : undefined, s.waits?.ref ?? s.power?.ref],
      ['交接阶段', handoff(s).wait?.phase, s.waits?.ref],
      ['标注模块', handoff(s).wait?.owner, s.waits?.ref],
      [
        '异常代码',
        s.open?.value.code === 0x1e || s.open?.value.code === 0x3b
          ? (exceptionName(s.open.value.args[0])?.name ?? s.open.value.args[0])
          : fault?.exceptionCode,
        s.open?.value.code === 0x1e || s.open?.value.code === 0x3b ? s.open?.ref : s.fault?.ref
      ],
      ['异常位置', nullExecution(s) ? '零地址执行' : normalized, s.fault?.ref],
      [
        '访问类型',
        accessText(s)?.state === 'missing'
          ? accessText(s)?.label
          : fault?.access
            ? { read: '读', write: '写', execute: '执行' }[fault.access]
            : undefined,
        s.fault?.ref
      ],
      ['下层 I/O 状态', io?.result?.label ?? (io ? '未核实' : undefined), s.fault?.ref],
      ['下层状态码', io?.result?.code, s.fault?.ref],
      ['访问目标范围', facts.range, s.fault?.ref],
      ['目标映像', facts.access?.name, s.fault?.ref],
      ['目标字节', facts.page, s.fault?.ref],
      ['优先核查', lead?.name, lead?.refs[0]],
      ['模块角色', lead && roleNames[lead.role], lead?.refs[0]],
      ['模块版本', lead?.version, lead?.moduleId ? s.moduleRefs[lead.moduleId] : undefined],
      ['映像键', image?.imageKey, image && s.moduleRefs[image.id]],
      ['Windows Build', s.open?.value.build, s.open?.ref],
      ['转储类型', sampleType(s), s.open?.ref],
      ['现场强度', f && strengthNames[f.level], f?.refs[0]],
      ['可用线程', s.threads ? String(s.threads.value.threads.length) + ' 条' : '未枚举', s.threads?.ref],
      [
        '已匹配符号',
        s.modules.filter((m) => m.symbolState === 'matched').length + ' / ' + s.modules.length,
        s.moduleRefs.m0
      ],
      ['文件指纹', s.file.sha256 || '未计算', s.actions.hash]
    ]
    return rows
  })
  return (
    <div className="scroll page-content comparison" data-testid="comparison">
      <div className="inline wrap">
        <div className="segmented pair-picker">
          {pairs.map((p) => (
            <button
              key={p.left + p.right}
              aria-pressed={p === currentPair}
              title={pairNames[p.kind]}
              aria-label={p.left + ' / ' + p.right + ' · ' + pairNames[p.kind]}
              className={p === currentPair ? 'selected' : ''}
              onClick={() => setPair(p.left + p.right)}
            >
              <span>
                {p.left} / {p.right}
              </span>
              <span className={pairTones[p.kind]}>
                {{ duplicate: '重复', similar: '相似', joint: '合查', separate: '分查', unknown: '不足' }[p.kind]}
              </span>
            </button>
          ))}
        </div>
        <div className="grow" />
        <Button
          kind="ghost"
          size="sm"
          icon={Network}
          onClick={() => go('graph', 'all', currentPair.left + currentPair.right)}
        >
          跨样本图谱
        </Button>
      </div>
      <div className="compare-lead">
        <div className="inline">
          <PairTitle p={currentPair} />
          <PairBadge kind={currentPair.kind} />
        </div>
        <p className="lead">{currentPair.reason}</p>
        {currentPair.kind === 'duplicate' && (
          <div className="identity-match" data-testid="pair-identities">
            <div>SHA-256 · 仅计为一次独立崩溃</div>
            {pairSamples.map((s) => (
              <div className="inline" key={s.id}>
                <Badge id={s.id} />
                <code>{s.file.sha256}</code>
                <Refs ids={[s.actions.hash]} />
              </div>
            ))}
          </div>
        )}
        <div className="comparison-facts">
          {anyHandoff && (
            <div>
              <b className={hand.comparable ? 'ok' : 'attention'}>条件</b>
              <span>
                {hand.comparable
                  ? '电源操作、标注模块和阶段对齐'
                  : '尚未同时对齐操作、模块与阶段，不能比较交接方向'}
                {hand.manual ? ' · 含未独立验证的人工标注' : ''}
              </span>
            </div>
          )}
          {(
            [
              ['共性', currentPair.common, 'ok'],
              ['冲突', currentPair.conflicts, 'bad'],
              ['缺口', currentPair.missing, 'attention']
            ] as const
          ).map(
            ([label, items, tone]) =>
              items.length > 0 && (
                <div key={label}>
                  <b className={tone}>{label}</b>
                  <span>{items.join(' · ')}</span>
                </div>
              )
          )}
        </div>
        <div className="inline wrap">
          <Refs ids={focusRefs(currentPair, file.evidence)} limit={6} />
          <div className="grow" />
          {currentPair.kind === 'separate' ? (
            <TrialLinks pair={currentPair} />
          ) : currentPair.kind === 'duplicate' ? (
            pairs.some((p) => p.kind !== 'duplicate') && (
              <Button
                size="sm"
                kind="soft"
                icon={GitCompareArrows}
                onClick={() => {
                  const other = pairs.find((p) => p.kind !== 'duplicate')!
                  setPair(other.left + other.right)
                }}
              >
                切换到非重复样本
              </Button>
            )
          ) : (
            <Button
              size="sm"
              kind="soft"
              icon={ScanSearch}
              disabled={busy}
              onClick={() =>
                question(
                  pairSamples.some((v) => diagnostic(v.open?.value.code))
                    ? '比较这些转储的采集方式和现场证据'
                    : '请尝试推翻这两次蓝屏属于同一问题的判断',
                  file.samples.length > 2 ? onlyPair(currentPair) : 'all'
                )
              }
            >
              {file.samples.length > 2 ? '仅核查 ' + currentPair.left + ' / ' + currentPair.right : '跨样本反证'}
            </Button>
          )}
        </div>
      </div>
      <Block
        title="并排核对"
        icon={GitCompareArrows}
        className="compare-block"
        tail={
          <label className="checkbox">
            <input type="checkbox" checked={diff} onChange={(e) => setDiff(e.target.checked)} />
            仅显示差异
          </label>
        }
      >
        <div className="matrix-wrap">
          <table className="matrix">
            <thead>
              <tr>
                <th>现场特征</th>
                {subjects.map((s, i) => (
                  <th key={s.id} className={i > 1 ? 'outside' : ''}>
                    <button onClick={() => go('overview', s.id)} title={s.file.name}>
                      <Badge id={s.id} />
                      <span>
                        {i > 1 ? '参照 · ' : ''}
                        {sampleName(s)}
                      </span>
                    </button>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {cells[0]!.map(([label], i) => {
                const values = cells.map((col) => col[i]!)
                if (values.every((v) => v[1] === undefined)) return null
                const changed = values[0]![1] !== values[1]![1]
                if (diff && !changed) return null
                return (
                  <tr key={label} className={changed ? 'different' : ''}>
                    <th>{label}</th>
                    {values.map(([, value, ref], index) => (
                      <td className={index > 1 ? 'outside' : ''} title={String(value ?? '暂缺')} key={index}>
                        <div
                          className={cn(
                            'matrix-value',
                            typeof value === 'string' && /^[\da-z._]+/i.test(value) && 'mono'
                          )}
                        >
                          {String(value ?? '—')}
                        </div>
                        {ref && <Refs ids={[ref]} />}
                      </td>
                    ))}
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
        <p className="fine-print">
          差异仅比较 {currentPair.left} / {currentPair.right}
          ，缺失项用横线表示。异常位置以模块和相对偏移展示，映像键单独列出。模块共现和相同停止码不能证明根因。
        </p>
      </Block>
      <NextStep text={currentPair.next} refs={focusRefs(currentPair, file.evidence)} />
    </div>
  )
}

export function Versions() {
  const { file, modal } = useCase()
  if (!file.judgments.length) return <Empty title="尚未形成判断版本" detail="获取第一批现场证据后可查看变化。" />
  return (
    <div className="scroll page-content versions">
      {[...file.judgments].reverse().map((j, i) => (
        <article className="version-row" key={j.version}>
          <span className="rev">v{j.version}</span>
          <div className="grow">
            <div className="inline wrap">
              <h3>{j.trigger}</h3>
              {!i && <Hint tone="ok">当前</Hint>}
              {file.judgments.length > 1 && (
                <Button
                  size="xs"
                  kind="soft"
                  icon={GitCompareArrows}
                  data-testid={'diff-v' + j.version}
                  onClick={() => modal('revision', String(i ? j.version : file.judgments.at(-2)!.version))}
                >
                  {i ? '与当前对照' : '与上一版对照'}
                </Button>
              )}
              <time>{stamp(j.at)}</time>
            </div>
            <ul className="bullets">
              {j.changes.map((text, k) => (
                <li key={k}>{text}</li>
              ))}
            </ul>
            <details open={i === 0}>
              <summary>查看当时的结论与引用</summary>
              {j.pairs.length > 0 && (
                <>
                  {!!i && <p className="fine-print">下列判断保留当时的版本。点选样本对可核对当前结果。</p>}
                  <PairRows pairs={j.pairs} historical={!!i} />
                </>
              )}
              {j.findings.map((f) => (
                <div key={f.target} className="version-finding">
                  <span>
                    <Badge id={f.target} />
                    <b>{f.code}</b>
                    <StrengthBadge value={f.level} />
                  </span>
                  <p>{f.summary}</p>
                  <Refs ids={f.refs} />
                </div>
              ))}
            </details>
          </div>
        </article>
      ))}
    </div>
  )
}
export function Lab() {
  const { file, modal, target, busy } = useCase()
  const entries = file.evidence.filter((e) => e.source === 'manual' && e.op === 'manual')
  const replaced = new Map(entries.filter((e) => e.replaces).map((e) => [e.replaces, e.id]))
  return (
    <div className="scroll page-content lab">
      <div className="lab-heading">
        <h2>把复现条件带回案件</h2>
        <p>将人工观察与调试器结果分开保存。记录没有发生蓝屏的测试，给版本对照留下分母。</p>
      </div>
      <Block
        icon={FlaskConical}
        title="复测批次"
        tail={
          <Button size="sm" kind="soft" icon={Plus} disabled={busy} onClick={() => modal('trial')}>
            添加复测
          </Button>
        }
      >
        {!file.experiments.length ? (
          <p className="blank-line">还没有复测记录。建议记录设备、触发条件、驱动构建与实际运行次数。</p>
        ) : (
          <div className="trial-list">
            {[...file.experiments].reverse().map((x) => (
              <div key={x.id}>
                <div className="inline wrap">
                  <Badge id={x.target} />
                  <strong>{x.build}</strong>
                  <Hint tone={x.outcome === 'crash' ? 'bad' : x.outcome === 'pass' ? 'ok' : 'attention'}>
                    {
                      { crash: '出现蓝屏', pass: '未复现', notReached: '未触发目标路径', missing: '缺少结果' }[
                        x.outcome
                      ]
                    }
                  </Hint>
                  <span>{x.runs} 次</span>
                  <div className="grow" />
                  <Refs ids={[x.ref]} />
                </div>
                <p>{x.scene}</p>
                {x.note && <small>{x.note}</small>}
              </div>
            ))}
          </div>
        )}
      </Block>
      <Block
        title="外部调试与人工记录"
        icon={SquareTerminal}
        tail={
          <Button
            kind="soft"
            size="sm"
            icon={FileInput}
            disabled={busy}
            onClick={() => modal('manual', undefined, target)}
          >
            接管与回填
          </Button>
        }
      >
        {!entries.length ? (
          <p className="blank-line">
            在 WinDbg 中复核后，将原文按样本回填。交接状态需要绑定到本机的请求和对应模块。
          </p>
        ) : (
          <div className="trial-list">
            {[...entries].reverse().map((e) => {
              const s = file.samples.find((item) => item.id === e.target && item.waits?.ref === e.id)
              const live = s?.waits?.value
              const mark = live?.origin === 'manual' && live.state !== 'unknown'
              const newer = replaced.get(e.id)
              return (
                <div key={e.id}>
                  <div className="inline">
                    <Badge id={e.target} />
                    <strong>{e.title}</strong>
                    {newer ? (
                      <Hint>历史标注 · 后续见 {newer}</Hint>
                    ) : mark && s ? (
                      <Hint tone="attention">{s.symbolSnapshot ? '仅历史可见' : outcome(s)}</Hint>
                    ) : null}
                    <div className="grow" />
                    {mark && s && !newer && (
                      <Button
                        size="sm"
                        disabled={busy}
                        onClick={() => modal('manual', undefined, s.id)}
                        data-testid={'review-handoff-' + s.id}
                      >
                        核对或撤回
                      </Button>
                    )}
                    <Refs ids={[e.id]} />
                  </div>
                  <small>
                    {stamp(e.at)} · {e.detail}
                  </small>
                </div>
              )
            })}
          </div>
        )}
      </Block>
      <Note>“没有再现”和“没有走到故障路径”是两种观察。单次通过不会把当前案件自动标记为已修复。</Note>
    </div>
  )
}
