// 三个保留的 V1 手工联调入口共用。解析完完整参数列表前不访问任何凭据。
export function paidConsent(kind: 'review' | 'joint' | 'power', args: readonly string[],
  read: () => string | undefined = () => process.env.KIMI_API_KEY) {
  const positional = args.filter(value => value !== '--allow-paid' && value !== '--summary')
  const scenario = positional[0]
  const summary = args.includes('--summary')
  const valid = kind === 'power' ? positional.length === 0
    : positional.length === 1 && ((kind === 'review' && (scenario === 'power' || scenario === 'watchdog'))
      || (kind === 'joint' && (scenario === 'service' || scenario === 'watchdog')))
  if (!valid || !args.includes('--allow-paid') || (summary && kind !== 'review')
    || args.length !== positional.length + 1 + Number(summary)) {
    const usage = kind === 'review' ? 'power 或 watchdog，可选 --summary'
      : kind === 'joint' ? 'service 或 watchdog' : '无需场景名'
    throw new Error('仅用于向 Kimi Code 发送合成案例，可能产生费用。请明确传入 --allow-paid。' + usage + '。')
  }
  const key = read()?.trim()
  if (!key?.startsWith('sk-kimi-')) throw new Error('请通过环境变量提供 Kimi Code 凭据')
  return { scenario, summary, key }
}
