import { ArrowUpRight, GitCompareArrows, ScanSearch } from 'lucide-react'
import { type CaseFile, type Hypothesis, type Pair, type Sample } from '../../shared/v2/case'
import { handoff } from '../../shared/v2/handoff'
import { pageCheck } from '../../shared/v2/inpage'
import { observationView } from '../../shared/v2/module-record'
import { accessModule, canFaultDetails } from '../../shared/v2/operation'
import { framePosition } from '../../shared/v2/stack'
import { Badge, Block, Button, cn, Refs, useCase } from './common'
import { operationFacts } from './Operation'

interface Observation {
  label: string
  detail?: string
  refs: (string | undefined)[]
  incomplete?: boolean
}

type Basis = { title: string; read: (sample: Sample) => Observation }

// 两份样本只展示改变判断所需的原始观测。跨机器不能靠内核地址、线程号或 IRP 层号对齐。
function chooseBasis(samples: Sample[], pair: Pair): Basis | undefined {
  if (samples.length !== 2 || samples.some((s) => s.symbolSnapshot)) return
  if (pair.kind === 'duplicate')
    return {
      title: '文件指纹',
      read: (s) => ({
        label: 'SHA-256',
        detail: s.file.sha256,
        refs: [s.actions.hash],
        incomplete: !s.file.sha256
      })
    }
  if (samples.every((s) => pageCheck(s)))
    return {
      title: '页面调入 · 下层 I/O 状态',
      read: (s) => {
        const status = pageCheck(s)!
        const result = status.result
        return {
          label: result?.label ?? '待核实',
          detail: result ? result.code + ' · ' + result.name : status.text,
          refs: [s.fault?.ref ?? s.open?.ref],
          incomplete: !result
        }
      }
    }
  if (samples.every((s) => s.power?.value.subtype === 4))
    return {
      title: 'PnP 持锁线程 · 采集时状态',
      read: (s) => {
        const { status, thread } = operationFacts(s)
        return {
          label: status ?? '状态未核实',
          detail: thread ? '仅反映采集瞬间，不能推断完整等待链' : '当前 CPU 栈不能代替持锁线程',
          refs: thread?.refs ?? [s.power?.ref],
          incomplete: !thread
        }
      }
    }
  if (samples.every((s) => s.power?.value.subtype === 3)) {
    if (samples.some((s) => s.waits))
      return {
        title: '请求的交接方向',
        read: (s) => {
          const link = handoff(s)
          const item = link.status === 'linked' ? link.wait : undefined
          return {
            label: item ? (item.state === 'queued' ? '发送前排队' : '已交给下层') : '方向待核实',
            detail:
              item?.origin === 'manual'
                ? '人工标注 · 需独立复核'
                : item?.origin === 'replay'
                  ? '合成回放'
                  : '该请求缺少可绑定记录',
            refs: [s.waits?.ref, s.power?.ref],
            incomplete: !item
          }
        }
      }
    return {
      title: '电源操作与目标状态',
      read: (s) => {
        const { operation, state } = operationFacts(s)
        return { label: state ?? '未核实', detail: operation, refs: [s.power?.ref], incomplete: !state }
      }
    }
  }
  if (samples.every((s) => canFaultDetails(s) && !pageCheck(s)))
    return {
      title: '异常访问目标',
      read: (s) => {
        const { range, access, page } = operationFacts(s)
        return {
          label: range ?? '尚未核实',
          detail: [access?.name, page].filter(Boolean).join(' · '),
          refs: [s.fault?.ref, access && s.moduleRefs[access.id]],
          incomplete: !range
        }
      }
    }
}

export function PairProof({ pair }: { pair: Pair }) {
  const { file, go } = useCase()
  const samples = file.samples
    .filter((s) => s.id === pair.left || s.id === pair.right)
    .map((s) => observationView(file, s))
  const basis = chooseBasis(samples, pair)
  const facts = [
    ['共同点', pair.common],
    ['差异', pair.conflicts],
    ['待补证', pair.missing]
  ] as const
  if (!basis && facts.every(([, v]) => !v.length)) return null
  return (
    <Block
      icon={GitCompareArrows}
      title={basis?.title ?? '对比依据'}
      tail={
        <Button kind="ghost" size="sm" onClick={() => go('compare', 'all', pair.left + pair.right)}>
          逐项核对 <ArrowUpRight size={13} />
        </Button>
      }
    >
      {basis ? (
        <div data-testid="pair-proof" className="contrast-rows">
          {samples.map((s) => {
            const observation = basis.read(s)
            return (
              <div className="contrast-row" key={s.id}>
                <Badge id={s.id} />
                <strong className={observation.incomplete ? 'quiet' : undefined}>{observation.label}</strong>
                <span className={cn('proof-detail', !observation.incomplete && 'mono')}>{observation.detail}</span>
                <Refs ids={observation.refs} limit={2} />
              </div>
            )
          })}
        </div>
      ) : (
        <dl className="compact-facts">
          {facts.flatMap(([title, values]) =>
            values.length
              ? [<dt key={title}>{title}</dt>, <dd key={title + '-value'}>{values.join(' · ')}</dd>]
              : []
          )}
        </dl>
      )}
    </Block>
  )
}

type Direction =
  | { kind: 'pair'; a: Sample; b: Sample; claim: Hypothesis; position: NonNullable<Hypothesis['position']> }
  | { kind: 'gap'; a: Sample; reason: 'ambiguous' | 'noMatch' | 'noMapping'; ref: string }

/** 全案归并的优先级与定向核验是两个独立问题。只显示本版有原始凭据的对照。 */
export function lastDirection(file: CaseFile): Direction | undefined {
  const version = file.judgments.at(-1)?.version
  const turn = file.turns.findLast(
    (t) => t.endVersion === version && (t.positionGap || t.hypotheses.some((h) => h.position))
  )
  if (!turn) return
  const claim = turn.hypotheses.find((h) => h.position)
  const position = claim?.position
  const stopped = turn.positionGap
  const anchor = file.samples.find((s) => s.id === (position?.anchor ?? stopped?.anchor))
  if (!anchor || anchor.symbolSnapshot) return
  const a = observationView(file, anchor)
  if (!a.fault?.value.detailed || !canFaultDetails(a)) return
  if (stopped && !position && stopped.ref === a.fault.ref)
    return { kind: 'gap', a, reason: stopped.reason, ref: stopped.ref }
  if (!position || !claim || position.faultRefs[0] !== a.fault.ref) return
  const peer = file.samples.find((s) => s.id === position.peer)
  if (!peer || peer === anchor || peer.symbolSnapshot) return
  const b = observationView(file, peer)
  if (!b.fault || b.fault.ref !== position.faultRefs[1] || !canFaultDetails(b)) return
  if (!b.fault.value.detailed && claim.verdict !== 'open') return
  if (!framePosition(b, b.fault.value).moduleId || !framePosition(a, a.fault.value).moduleId) return
  if (position.kind === 'image' && !accessModule(a)) return
  return { kind: 'pair', a, b, claim, position }
}

export function PositionCheck({ direction }: { direction: Direction }) {
  const { go } = useCase()
  const { a } = direction
  if (direction.kind === 'gap') {
    return (
      <Block icon={ScanSearch} title={'定向对照 · 从 ' + a.id + ' 出发'}>
        <div className="position-proof" data-testid="position-stop">
          <div className="inline wrap">
            <strong>停止定向补查</strong>
            <div className="grow" />
            <Refs ids={[direction.ref]} />
          </div>
          <p>
            {
              {
                ambiguous: '多份样本都符合位置条件，请缩小提问范围。',
                noMatch: '没有找到能核实的位置对应，仍可能有共同上游。',
                noMapping: '目标无法唯一映射到已加载映像，也没有可比的低地址线索。'
              }[direction.reason]
            }
          </p>
        </div>
      </Block>
    )
  }
  const { b, position, claim: h } = direction
  const { anchor, peer, kind, rva, predicted, faultRefs } = position
  const low = kind === 'low',
    ok = h.verdict === 'supported',
    bad = h.verdict === 'challenged'
  const pair = [anchor, peer].sort().join('')
  const label = { supported: '位置相符', challenged: '发现反例', open: '等待补查', blocked: '缺少证据' }[h.verdict]
  const at = (s: Sample) => s.modules.find((m) => m.id === s.fault?.value.moduleId)?.name
  const line = (from: string, to: string, offset: string, verified: boolean, image?: string) => (
    <div className="position-line">
      <span>{from}</span>
      <span className={cn('position-mid mono', verified && 'aligned', !verified && bad && 'different')}>
        {verified ? (
          <span className="proof-address">
            {image && <span title={image}>{image}</span>}
            <b>{offset}</b>
          </span>
        ) : (
          label
        )}
      </span>
      <span>{to}</span>
    </div>
  )
  return (
    <Block
      icon={ScanSearch}
      title={'本次定向对照 · ' + anchor + ' / ' + peer}
      tail={
        <Button size="sm" kind="ghost" onClick={() => go('compare', 'all', pair)}>
          并排查看 {anchor} / {peer}
          <ArrowUpRight size={14} />
        </Button>
      }
    >
      <div className="position-proof" data-testid="position-check">
        {line(anchor + (low ? ' 故障指令' : ' 访问目标'), peer + ' 故障指令', 'RVA ' + rva, true, at(b))}
        {line(
          anchor + (low ? ' 访问目标' : ' 故障指令'),
          peer + ' 访问目标',
          (low ? '低地址 ' : 'RVA ') + predicted,
          ok,
          low ? undefined : at(a)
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
