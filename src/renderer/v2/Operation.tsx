import { ScanSearch, ChevronRight, ArrowUpRight } from 'lucide-react'
import { displayAddress, type Sample } from '../../shared/v2/case'
import { failedPageAttempt, ioLimit, pageCheck } from '../../shared/v2/inpage'
import { activeSite, deviceModule, requestSites } from '../../shared/v2/handoff'
import type { NativePowerLayer } from '../../shared/v2/native'
import {
  accessModule,
  callbackModule,
  canFaultDetails,
  canPowerDetails,
  linkedThread,
  targetLabel,
  threadLabel
} from '../../shared/v2/operation'
import { Button, Hint, Refs, useCase } from './common'
import { accessText, pdoText, threadText } from '../../shared/v2/scene'

const accessRange = { zero: '零地址', low: '低 64 KiB · 非零', kernel: '内核地址区间', other: '其他地址区间' }
const byteStatus = { captured: '可读 1 字节', unavailable: '未读到目标字节', not_checked: '未探测目标字节' }
const minorNames = ['WAIT_WAKE', 'POWER_SEQUENCE', 'SET_POWER', 'QUERY_POWER']

export function operationFacts(s: Sample) {
  const p = s.power?.value
  const fault = s.fault?.value
  const active = activeSite(s)?.layer
  const thread = linkedThread(s)
  const target = accessModule(s)
  return {
    operation: active?.minor !== undefined ? minorNames[active.minor] : undefined,
    state: active && p?.detailed ? targetLabel(active) : undefined,
    completion: active && callbackModule(s, active),
    thread,
    status: threadLabel(thread?.state, thread?.waitReason),
    access: target,
    range: fault?.detailed && fault.targetClass ? accessRange[fault.targetClass] : undefined,
    page: fault?.detailed && fault.targetPage ? byteStatus[fault.targetPage] : undefined
  }
}

function Check({ s, power = false }: { s: Sample; power?: boolean }) {
  const { busy, send, file, go } = useCase()
  if (file.replay) return null
  const available = power ? canPowerDetails(s) : canFaultDetails(s)
  const queried = power ? s.power?.value.detailed : s.fault?.value.detailed
  if (queried) return null
  if (!available)
    return power && [3, 4].includes(s.power?.value.subtype ?? 0) ? (
      <div className="check-more">
        <span>核对该对象前，需匹配内核符号并验证停止参数。</span>
        <Button size="sm" onClick={() => go('symbols', s.id)}>
          检查符号
        </Button>
      </div>
    ) : null
  const pnp = s.power?.value.subtype === 4
  const io = !power && pageCheck(s)
  const attempt = io && failedPageAttempt(file, s)
  const action = power ? 'powerDetails' : 'faultDetails'
  return (
    <div className="check-more">
      <span>
        {power ? (
          pnp ? (
            '读取持锁线程的调度状态。'
          ) : (
            '核实目标电源状态、完成例程与关联线程。'
          )
        ) : attempt ? (
          <>
            上次补查未能读全记录。
            <Refs ids={[attempt.id]} />
          </>
        ) : io ? (
          '读取第三个异常参数，核实调入失败的下层状态。'
        ) : (
          '检查访问目标的映像范围和保存情况。'
        )}
      </span>
      <Button
        size="sm"
        kind="soft"
        icon={ScanSearch}
        disabled={busy || !!s.symbolSnapshot}
        data-testid={'scene-' + action}
        onClick={() => send({ op: 'tool', action: { sample: s.id, op: action } })}
      >
        {power
          ? pnp
            ? '检查持锁线程'
            : '补查电源操作'
          : io
            ? attempt
              ? '重试核对下层状态'
              : '核对下层 I/O 状态'
            : '核对访问目标'}
      </Button>
    </div>
  )
}

export function RequestLayer({ s, layer: l }: { s: Sample; layer: NativePowerLayer }) {
  const { modal } = useCase()
  const bound = requestSites(s).find((x) => x.layer === l)
  const target = bound && s.power?.value.detailed ? targetLabel(l) : undefined
  const callback = bound && callbackModule(s, l)
  const minor = bound && l.minor !== undefined ? minorNames[l.minor] : undefined
  return (
    <div className="irp-layer">
      <span className="mono">{String(l.index).padStart(2, '0')}</span>
      <button className="link mono" disabled={!bound} onClick={() => modal('module', bound?.module.id, s.id)}>
        {bound?.module.name ?? '模块待核实'}
      </button>
      <span className="mono quiet">{displayAddress(l.device)}</span>
      {l.current && <Hint tone="purple">当前栈位置</Hint>}
      {(minor || callback || l.reason || target) && (
        <div className="slot-extra">
          {minor && <code>IRP_MN_{minor}</code>}
          {target && <Hint tone="info">目标 {target}</Hint>}
          {callback && (
            <button className="link" onClick={() => modal('module', callback.id, s.id)}>
              完成例程 · {callback.name}
              <ArrowUpRight size={13} />
            </button>
          )}
          {l.reason && <span className="attention">栈层信息不完整</span>}
          <Refs
            ids={[s.power?.ref, bound && s.moduleRefs[bound.module.id], callback && s.moduleRefs[callback.id]]}
          />
        </div>
      )}
    </div>
  )
}

export function PowerFacts({ s }: { s: Sample }) {
  const { modal } = useCase()
  const p = s.power?.value
  if (!p) return null
  const { thread, status } = operationFacts(s)
  const check = pdoText(s) ?? threadText(s)
  return (
    <>
      {check && (p.subtype === 4 || p.pdoCheck) && (
        <div className="inline wrap scene-check" data-testid="power-proof">
          <Hint tone={check.state === 'fact' ? 'ok' : check.state === 'conflict' ? 'bad' : 'attention'}>
            {check.label}
          </Hint>
          <span>{check.text}</span>
          <Refs ids={[s.open?.ref, s.power?.ref]} />
        </div>
      )}
      {thread && (
        <div className="inline wrap check-fact">
          <span>{thread.role}</span>
          <strong>{status}</strong>
          <Refs ids={thread.refs} />
        </div>
      )}
      {p.parameterPages && (
        <div className="parameter-pages" data-testid="parameter-pages">
          <div className="inline wrap">
            <span>参数起始字节</span>
            {(
              [
                ['pdo', 'PDO'],
                ['irp', 'IRP'],
                ['blockedThread', '第 3 参数'],
                ['triage', 'TRIAGE']
              ] as const
            ).map(([page, label]) => {
              const state = p.parameterPages![page]
              return (
                state && (
                  <Hint key={page} tone={state === 'captured' ? 'info' : 'attention'}>
                    {label} · {{ captured: '可读', unavailable: '未读到', not_checked: '未探测' }[state]}
                  </Hint>
                )
              )
            })}
            <Refs ids={[s.power?.ref]} />
          </div>
          <p>
            {p.triageVerified === true
              ? 'TRIAGE 签名与版本已核实。'
              : p.triageVerified === false
                ? '未核实 TRIAGE 签名与版本。'
                : '尚未解析对象布局。'}
            起始字节可读不能证明结构完整。
          </p>
        </div>
      )}
      {p.detailed && (
        <p className="fine-print">
          仅能确认已读取到的目标或状态。记录完成例程不能证明它已经执行，调度状态也不能确定等待对象。
        </p>
      )}
      {p.devices.length > 0 && (
        <details className="object-list">
          <summary>
            <ChevronRight size={14} />
            设备附加链 · {p.devices.length} 层<span>与请求栈分开核对</span>
          </summary>
          {p.devices.map((d, i) => {
            const module = deviceModule(s, d)
            return (
              <div key={i}>
                <span className="mono">{displayAddress(d.device)}</span>
                <button
                  className="link mono"
                  disabled={!module}
                  onClick={() => modal('module', module?.id, s.id)}
                >
                  {module?.name ?? '模块待核实'}
                </button>
                <Refs ids={[s.power?.ref, module && s.moduleRefs[module.id]]} />
              </div>
            )
          })}
        </details>
      )}
      <Check s={s} power />
    </>
  )
}

export function AccessFacts({ s }: { s: Sample }) {
  const { modal } = useCase()
  const { range, access, page } = operationFacts(s)
  const check = accessText(s)
  const io = pageCheck(s)
  if (check?.state === 'missing')
    return (
      <div data-testid="access-missing" className="inline wrap scene-check">
        <Hint tone="attention">{check.label}</Hint>
        <span>{check.text}</span>
        <Refs ids={[s.fault?.ref]} />
      </div>
    )
  return s.fault?.value.detailed ? (
    <div className="access-result" data-testid="access-result">
      {io && (
        <div className="inline wrap" data-testid="page-io-result">
          <strong>下层 I/O</strong>
          {io.result ? (
            <>
              <Hint tone="attention">{io.result.label}</Hint>
              <span className="mono">
                {io.result.name} · {io.result.code}
              </span>
            </>
          ) : (
            <Hint tone="attention">{io.text}</Hint>
          )}
          <Refs ids={[s.fault.ref]} />
        </div>
      )}
      <div className="inline wrap">
        <strong>访问目标</strong>
        {range && <Hint tone="info">{range}</Hint>}
        {page && <Hint tone={s.fault.value.targetPage === 'captured' ? 'ok' : 'attention'}>{page}</Hint>}
        {access && (
          <button className="link mono" onClick={() => modal('module', access.id, s.id)}>
            {access.name}
            <ArrowUpRight size={13} />
          </button>
        )}
        <Refs ids={[s.fault.ref, access && s.moduleRefs[access.id]]} />
      </div>
      <p>
        {io
          ? ioLimit + io.next
          : '访问位置与执行指令的位置分开判断。目标落入某映像范围不能确定对象来源，转储中的可读性也不能证明崩溃时的访问权限。'}
      </p>
    </div>
  ) : (
    <Check s={s} />
  )
}
