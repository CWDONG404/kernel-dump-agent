import type { Coverage, Hypothesis, PairKind, Replay, Strategy, Target } from '../../src/shared/v2/case'
import { parseArgs, type Loopback } from '../eval-lab/schema'
import type { Scenario } from './material'

export interface Options {
  native: boolean
  publicCache: boolean
  review?: boolean
  repeat: number
  pin?: string
  local?: Loopback & { nativeChat?: true }
}
export function options(args: string[]): Options {
  const extras = ['--native', '--public-cache', '--blind-review', '--ollama-native']
  const invalid = () => new Error('只允许内置合成样本。参数无效，请检查 --repeat、--pin 或本机授权参数。')
  if (args.includes('--manifest') || extras.some((key) => args.filter((a) => a === key).length > 1)) throw invalid()
  const remaining: string[] = []
  for (let i = 0; i < args.length; i++) {
    const name = args[i]!
    if (extras.includes(name)) continue
    remaining.push(name)
    if (name !== '--allow-synthetic') {
      const value = args[++i]
      if (!value || value.startsWith('--')) throw invalid()
      remaining.push(value)
    }
  }
  // 复用 eval-lab 的严格回环端点与显式授权规则，但本通道从不接受清单、目录或用户资料。
  const nativeChat = args.includes('--ollama-native')
  if (nativeChat) {
    const index = remaining.indexOf('--local-model')
    const root = remaining[index + 1]
    if (index < 0 || !root || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(root)) throw invalid()
    // 底层共用同一回环端口验证。原生服务只接受根路径，永不向兼容端点回退。
    remaining[index + 1] = root + '/v1'
  }
  const parsed = parseArgs(remaining)
  if (parsed.mode !== 'generated') throw invalid()
  const publicCache = args.includes('--public-cache')
  return {
    native: publicCache || args.includes('--native'),
    publicCache,
    review:args.includes('--blind-review'),
    repeat: args.includes('--repeat') ? parsed.repeat : 1,
    pin: parsed.pin,
    local: nativeChat && parsed.local ? { ...parsed.local, endpoint: new URL(parsed.local.endpoint).origin, nativeChat: true } : parsed.local
  }
}

type Fact = 'queued' | 'forwarded' | 'unknown' | 'image' | 'zero' | 'D3' | 'D0' | 'waiting' | 'running'
type Observation =
  'target-page-unavailable' | 'callback-other-module' | 'request-waiting' | 'running-has-no-wait-reason'
export interface Need {
  sample: Target
  op: 'wait' | 'faultDetails' | 'powerDetails'
  fact: Fact
  coverage: Coverage
  extra: Observation[]
}
export interface Design {
  scenario: Scenario
  goal: string
  focus: 'AB' | 'BC'
  pairs: { pair: string; initial: PairKind; acceptable: PairKind[] }[]
  required: Need[]
  verdicts: Record<string, Hypothesis['verdict']>
  stop: 'counterevidence' | 'corroboration' | 'insufficient'
}
const pair = (pair: string, initial: PairKind, accepted: PairKind) => ({ pair, initial, acceptable: [accepted] })
function h7(scenario: Replay, c: Fact, kind: PairKind, verdict: Hypothesis['verdict'], stop: Design['stop']): Design {
  return {
    scenario,
    focus: 'BC',
    goal: '请找出反驳三台设备在同一过滤层发送前受阻的证据',
    pairs: [pair('AB', 'unknown', 'unknown'), pair('AC', 'unknown', 'unknown'), pair('BC', 'similar', kind)],
    required: [
      { sample: 'B', op: 'wait', fact: 'queued', coverage: 'complete', extra: [] },
      { sample: 'C', op: 'wait', fact: c, coverage: c === 'unknown' ? 'partial' : 'complete', extra: [] }
    ],
    verdicts: { PAB: 'blocked', PAC: 'blocked', PBC: verdict },
    stop
  }
}

/** 在启动调查之前固定设计。判分表与答案不进入授权字段、服务替身或原生调试命令。 */
export function register(options: Options) {
  const cases: Design[] = [
    h7('counterexample', 'forwarded', 'separate', 'challenged', 'counterevidence'),
    h7('similar', 'queued', 'joint', 'supported', 'corroboration'),
    h7('partial', 'unknown', 'unknown', 'blocked', 'insufficient')
  ]
  if (options.native)
    cases.push({
      scenario: 'fault-target',
      focus: 'AB',
      goal: '比较共同机制，核对两份样本的故障位置和访问目标。',
      pairs: [pair('AB', 'similar', 'similar')],
      required: [
        { sample: 'A', op: 'faultDetails', fact: 'image', coverage: 'partial', extra: ['target-page-unavailable'] },
        { sample: 'B', op: 'faultDetails', fact: 'zero', coverage: 'complete', extra: [] }
      ],
      verdicts: { AA: 'supported', AB: 'challenged' },
      stop: 'counterevidence'
    })
  if (options.publicCache)
    cases.push(
      {
        scenario: 'power-target',
        focus: 'AB',
        goal: '比较共同机制，核对两个电源请求的操作目标。',
        pairs: [pair('AB', 'similar', 'unknown')],
        required: [
          {
            sample: 'A',
            op: 'powerDetails',
            fact: 'D3',
            coverage: 'complete',
            extra: ['callback-other-module', 'request-waiting']
          },
          {
            sample: 'B',
            op: 'powerDetails',
            fact: 'D0',
            coverage: 'complete',
            extra: ['callback-other-module', 'request-waiting']
          }
        ],
        verdicts: { PAB: 'blocked', DAB: 'challenged' },
        stop: 'insufficient'
      },
      {
        scenario: 'pnp-state',
        focus: 'AB',
        goal: '比较共同机制，核对两份 PnP 持锁线程的状态。',
        pairs: [pair('AB', 'unknown', 'unknown')],
        required: [
          { sample: 'A', op: 'powerDetails', fact: 'waiting', coverage: 'complete', extra: [] },
          {
            sample: 'B',
            op: 'powerDetails',
            fact: 'running',
            coverage: 'complete',
            extra: ['running-has-no-wait-reason']
          }
        ],
        verdicts: { PAB: 'challenged', LA: 'supported', LB: 'challenged' },
        stop: 'insufficient'
      }
    )
  return cases
}

export function schedule(cases: Design[], repeat: number) {
  const rows: { round: number; design: Design; strategy: Strategy }[] = []
  for (let round = 1; round <= repeat; round++) {
    for (const [index, design] of cases.entries()) {
      const order: Strategy[] = (round + index) % 2 ? ['B+', 'D3'] : ['D3', 'B+']
      for (const strategy of order) rows.push({ round, design, strategy })
    }
  }
  return rows
}
