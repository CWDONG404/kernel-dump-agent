import type { ModelUsage } from '../../src/shared/v2/model'

/** 两个评测入口按同一口径核对回执。缺少分项时不从总量反算，也不能忽略已知超额。 */
export function tokenAudit(
  usage: (ModelUsage | null | undefined)[],
  limits: { inputTokens: number; outputTokens: number }
) {
  const perRequest = 1000
  const known = (key: keyof ModelUsage) => usage.reduce((sum, row) => sum + (row?.[key] ?? 0), 0)
  const total = (key: keyof ModelUsage) => (usage.every((row) => row?.[key] != null) ? known(key) : null)
  const inputTokens = total('inputTokens')
  const outputTokens = total('outputTokens')
  const overrun =
    known('inputTokens') > limits.inputTokens ||
    known('outputTokens') > limits.outputTokens ||
    known('totalTokens') > limits.inputTokens + Math.min(limits.outputTokens, usage.length * perRequest) ||
    usage.some(
      (row) => (row?.outputTokens ?? 0) > perRequest || (row?.totalTokens ?? 0) > limits.inputTokens + perRequest
    )
  const verified =
    inputTokens !== null &&
    outputTokens !== null &&
    usage.every((row) => row?.totalTokens == null || row.totalTokens === row.inputTokens! + row.outputTokens!)
  const tokenBudget = !usage.length ? 'unused' : overrun ? 'overrun' : verified ? 'verified' : 'unverified'
  return { inputTokens, outputTokens, tokenBudget, overrun }
}
