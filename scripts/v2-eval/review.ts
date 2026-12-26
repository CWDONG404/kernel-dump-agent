import { randomUUID } from 'node:crypto'
import type { Trial } from './experiment'

// 问题来自登记表，取证顺序来自已发出的目录选择。不拼接问题、解释、路径、日志或任何模型自由文本。
const tasks = {
  counterexample: '核对多份请求是否在同一层等待下发',
  partial: '核对多份请求是否在同一层等待下发',
  similar: '核对多份请求是否在同一层等待下发',
  'fault-target': '比较访问目标和故障位置',
  'power-target': '比较请求的电源操作目标',
  'pnp-state': '核对持锁线程的调度状态'
} as const

function allowed(value: string, pattern: RegExp) {
  if (typeof value !== 'string' || !pattern.test(value)) throw new Error('复核卡包含未登记内容，未导出。')
  return value
}
const ref = (value: string) => allowed(value, /^E\d{3,}$/)

/** 仅首轮。复核者看到每次决策时可见的观察、引用与拟执行动作，看不到模型措辞或标准答案。 */
export function blindReview(rows: Trial[]) {
  const id = randomUUID()
  const entries: Record<string, Pick<Trial, 'strategy' | 'scenario'>> = {}
  const cards = rows
    .filter((r) => r.round === 1)
    .map((r) => {
      const token = randomUUID()
      entries[token] = { strategy: r.strategy, scenario: r.scenario }
      if (!Object.hasOwn(tasks, r.scenario)) throw new Error('复核任务未登记。')
      const rounds = r.contexts.map((ctx, i) => {
        const menu = r.menu[i]
        const selected = menu
          ? menu.choices.flatMap((key) => {
              allowed(key, /^K[1-9]\d*$/)
              const item = menu.menu[Number(key.slice(1)) - 1]
              if (!item) throw new Error('复核目录缺少对应动作。')
              return item.map((op) =>
                allowed(op, /^[ABC]\.(?:threads|stack|module|powerDetails|faultDetails|lookup|wait)$/)
              )
            })
          : null
        const observed = ctx.visible.flatMap((v) =>
          v
            ? [
                {
                  sample: allowed(v.sample, /^[ABC]$/),
                  ref: ref(v.ref),
                  fact: allowed(v.fact, /^(?:queued|forwarded|unknown|image|zero|waiting|running|D[0-3]|S[0-5])$/)
                }
              ]
            : []
        )
        return { observed, selected, refs: menu?.refs.map(ref) ?? [] }
      })
      return {
        id: token,
        task: tasks[r.scenario],
        rounds,
        review: { sufficient: null, necessary: null, references: null, stop: null }
      }
    })
    .sort((a, b) => a.id.localeCompare(b.id))
  return {
    deck: {
      schema: 1,
      id,
      scope: '只复核可见观察和调查选择，不评价模型表述。空数组为主动停查，null 为缺少可核实的选择。',
      cards
    },
    key: { id, entries }
  }
}
