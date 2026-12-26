import type { CaseFile, Sample } from '../../shared/v2/case'
import { uniqueEvidence } from '../../shared/v2/module-record'
import { actionKey, powerThreadVerified } from '../../shared/v2/operation'
import type { Option } from './reasoning'

/** 动作缓存只表示可复用结果。这里从本代审计行恢复失败栈、未取到的页和上次轮到的样本。 */
export function threadProgress(file: CaseFile, s: Sample) {
  const missing = new Map<string | number, string>()
  let last = -1, sincePage = 0, at = 0
  for (const e of uniqueEvidence(file).values()) {
    at++
    const p = e.threadProbe
    if (!p || e.target !== s.id || e.epoch !== s.epoch || e.coverage === 'cancelled' ||
      p.generation !== (s.threadGeneration ?? 0) || e.source !== (file.replay ? 'replay' : 'dbgeng') ||
      !e.instance || s.threadInstance && e.instance !== s.threadInstance) continue
    const key = 'threadId' in p ? p.threadId : p.offset
    if (e.op !== (typeof key === 'string' ? 'stack' : 'threads')) continue
    missing.delete(key)
    if (e.coverage === 'failed' || e.coverage === 'absent') missing.set(key, e.id)
    last = at
    sincePage = typeof key === 'number' ? 0 : sincePage + 1
  }
  return { missing, last, sincePage }
}

// 在同一样本内先查直接关联线程、等待线程，再查其余线程。先排除既有结果和已尝试的缺口，
// 每类只留一个窗口，避免对整份大线程清单排序。穿插续页以免后面页的等待线程一直不可见。
export function threadChoices(file: CaseFile, s: Sample) {
  const { missing, last, sincePage } = threadProgress(file, s)
  const sample = s.id
  const limit = 12
  const linked = powerThreadVerified(s) && s.power?.value.threadId
  const seen = new Set(s.stacks.map(st => st.value.threadId))
  const direct: Option[] = [], waiting: Option[] = [], others: Option[] = []
  for (const t of s.threads?.value.threads ?? []) {
    if (t.current || seen.has(t.id) || missing.has(t.id)) continue
    const related = linked === t.id || s.waits?.value.thread === t.id
    const bucket = related ? direct : t.state === 5 ? waiting : others
    if (bucket.length === limit) continue
    const action = { sample, op: 'stack' as const, threadId: t.id }
    if (s.actions[actionKey(action)]) continue
    bucket.push({ action, group: '路径', purpose: related ? '交叉核对记录指向的等待线程' :
      '检查其他线程是否涉及相同模块，单独保留栈的来源' })
  }
  const items = [...direct, ...waiting, ...others].slice(0, limit)
  const offset = s.threads ? s.threads.value.nextOffset : 0
  if (offset !== null && !missing.has(offset)) {
    const action = { sample, op: 'threads' as const, ...(offset ? { offset } : {}) }
    if (!s.actions[actionKey(action)]) {
      const index = offset ? Math.max(direct.length, 2 - sincePage) : 0
      items.splice(index, 0, { action, group: '线程', purpose: offset
        ? '读取尚未覆盖的线程，避免把第一页当作完整清单' : '检查是否保留可补查的请求相关线程' })
    }
  }
  return { last, items }
}

/** 每次采集后都会重建选项。优先最久未轮到的样本，同轮交替挑选，保持非线程动作原顺序。 */
export function alternateThreads(list: Option[], queues: ReturnType<typeof threadChoices>[]) {
  if (queues.length < 2) return list
  queues.sort((a, b) => a.last - b.last)
  const ordered: Option[] = []
  for (let i = 0; i < Math.max(...queues.map(q => q.items.length)); i++) {
    for (const { items } of queues) if (items[i]) ordered.push(items[i]!)
  }
  let cursor = 0
  return list.map(o => o.group === '线程' || o.group === '路径' ? ordered[cursor++]! : o)
}
