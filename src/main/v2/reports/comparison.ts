import type { Sample } from '../../../shared/v2/case'
import { pageCheck } from '../../../shared/v2/inpage'
import { accessModule, canFaultDetails, linkedThread } from '../../../shared/v2/operation'
import { compareFaultSites, exceptionFamily, faultFamily, subtype } from '../judgment'
import { hasModuleRecord, hasObservation, type Lookup } from './coverage'
type Comparison = { observation: string; next: string; refs: (string | undefined)[] }

// 同一位置不等于同一对象。仅投影经过现场核验的对齐关系，不输出原始 IP、RVA、符号名或偏移值。
export function faultComparison(a: Sample, b: Sample, lookup: Lookup): Comparison | undefined {
  const x = a.open?.value.code, y = b.open?.value.code
  if (x === undefined || y === undefined || !faultFamily(x) ||
      (x !== y && !(exceptionFamily(x) && exceptionFamily(y)))) return
  const refs = [a.open?.ref, b.open?.ref, a.fault?.ref, b.fault?.ref]
  for (const s of [a, b]) {
    const f = s.fault?.value
    if (!f || !hasObservation(s, s.fault?.ref, lookup, ['fault', 'faultDetails'])) return
    if (f.contextIP === 'mismatch' || f.exceptionRecord === 'mismatch') {
      return { observation: '至少一份样本的异常现场存在冲突。', next: '先核对异常记录和上下文，再比较位置。', refs }
    }
    if (f.moduleId) {
      if (!hasModuleRecord(s, f.moduleId, lookup)) return
      refs.push(s.moduleRefs[f.moduleId])
    }
    const target = accessModule(s)
    if (target) {
      if (!hasModuleRecord(s, target.id, lookup)) return
      refs.push(s.moduleRefs[target.id])
    }
  }
  let match: ReturnType<typeof compareFaultSites>
  try {
    match = compareFaultSites(a, b)
  } catch {
    // 损坏的地址字段不能成为位置相符的依据，也不应阻止其余样本导出。
  }
  if (!match) return { observation: '故障位置无法唯一对齐。', next: '先核对模块范围、映像标识和故障偏移。', refs }
  const facts = [match.imageCompatible && match.rvaAligned ? '映像标识相近，故障 RVA 一致。'
    : !match.imageCompatible ? '尚未核实两份故障映像的标识相符。' : '故障 RVA 未能对齐。']
  if (match.statusAligned === false) facts.push('异常状态码不同。')
  if (match.accessAligned === false) facts.push('访问类型不同。')
  const details = canFaultDetails(a) && canFaultDetails(b) && a.fault?.value.detailed && b.fault?.value.detailed
  let next = '分别核对异常对象的来源和上一层调用者。'
  if (details) {
    if (match.targetClassAligned === false) facts.push('访问目标所在的地址类别不同。')
    if (match.targetNameAligned === false) facts.push('访问目标分别位于不同名称的模块中。')
    if (match.targetNameAligned) facts.push('访问目标均在同名模块的加载范围内，尚不能确定对象同源。')
    if (match.targetClassAligned === false || match.targetNameAligned === false)
      next = '分别核对访问目标的来源及传入路径，暂缓合并缺陷。'
  } else if (canFaultDetails(a) && canFaultDetails(b)) {
    next = '补查两份访问目标的地址类别、映像映射及保存范围。'
  }
  const left = pageCheck(a), right = pageCheck(b)
  if (left && right) {
    if (left.result && right.result && hasObservation(a, a.open?.ref, lookup, ['open']) && hasObservation(b, b.open?.ref, lookup, ['open'])) {
      facts.push((match.ioAligned ? '下层 I/O 状态相同。' : '下层 I/O 状态不同。') +
        a.id + ' 为' + left.result.display + '，' + b.id + ' 为' + right.result.display + '。')
      next = '分别核对每台机器的请求路径和同期设备事件，不能仅凭下层状态判定共同根因。'
    } else {
      facts.push('下层 I/O 状态尚未核齐。')
      next = '核对两份异常记录各自的第三个参数及覆盖情况。'
    }
  }
  return { observation: facts.join(''), next, refs }
}

export function observedThread(s: Sample, lookup: Lookup) {
  const thread = linkedThread(s)
  if (thread && thread.refs.every(ref => hasObservation(s, ref, lookup, ['power', 'powerDetails', 'threads'])))
    return thread
}

export function powerComparison(a: Sample, b: Sample, lookup: Lookup): Comparison | undefined {
  const x = subtype(a), y = subtype(b)
  if (x === undefined || y === undefined) return
  const refs = [a.open?.ref, b.open?.ref, a.power?.ref, b.power?.ref]
  if (x !== y) return {
    observation: '同为电源故障，但等待环节的参数子型不同。', next: '按各自的等待环节分别复现。', refs
  }
  if (x !== 4) return
  const first = observedThread(a, lookup), second = observedThread(b, lookup)
  const next = '分别核实等待对象和等待链，状态相同也不能确认同一阻塞原因。'
  if (!first || !second) return {
    observation: '两份 PnP 同步超时记录尚不能对齐持锁线程状态。', next: '先补查持锁线程及其调用栈。', refs
  }
  refs.push(...first.refs, ...second.refs)
  let observation = first.state === second.state ? 'PnP 持锁线程调度状态一致。' : 'PnP 持锁线程调度状态不同。'
  if (first.state === 5 && second.state === 5) {
    observation = '两份 PnP 持锁线程均处于等待态。'
    if (first.waitReason !== undefined && second.waitReason !== undefined)
      observation += first.waitReason === second.waitReason ? '等待原因码一致。' : '等待原因码不同。'
  }
  return { observation, next, refs }
}
