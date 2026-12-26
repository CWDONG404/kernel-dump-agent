import { z } from 'zod'
import { limits } from '../../src/main/v2/agent'
import type { Strategy, Target } from '../../src/shared/v2/case'
import { peerPrompt } from '../../src/shared/v2/lab'
import { sha } from '../eval-lab/schema'
import { options } from './design'
import { measure } from './service'

export const goal = peerPrompt('A')
export const inputs = ['image', 'null', 'captured'] as const
export type Fixture = (typeof inputs)[number]
export type Mode = 'local' | Strategy
export type Branch = { input: Fixture; swapped: boolean; expected: Target[] }
export function registered(): Branch[] {
  return [false, true].flatMap((swapped) =>
    inputs.map((input) => ({
      input,
      swapped,
      expected: (input === 'captured' ? ['A'] : ['A', (input === 'image') !== swapped ? 'B' : 'C']) as Target[]
    }))
  )
}

export function branchOptions(args: string[]) {
  const explicit = '--synthetic-question'
  if (
    args.some((a) => ['--manifest', '--public-cache', '--native', '--blind-review'].includes(a)) ||
    args.filter((a) => a === explicit).length > 1 ||
    args.some((a, i) => a === explicit && ['--local-model', '--model', '--pin', '--repeat'].includes(args[i - 1] ?? ''))
  )
    throw Error('本题只接收内置分支和回环推理参数')
  const parsed = options(args.filter((a) => a !== explicit))
  const question = args.includes(explicit)
  if (question && !parsed.local) throw Error('合成问题开关只供显式授权的回环模型使用')
  return { repeat: parsed.repeat, pin: parsed.pin, local: parsed.local, question }
}
export function order(round: number, swapped: boolean): Mode[] {
  return (round % 2 === 1) !== swapped ? ['B+', 'local', 'D3'] : ['D3', 'local', 'B+']
}
export const grantFor = (question: boolean) => ({
  requests: limits.calls,
  bytes: limits.bytes,
  pause: true,
  fields: { question, names: false, versions: false }
})
/** 每个分支预先登记目标的类别和读取覆盖度。不可用字节与未尝试读取是两项不同观察。 */
export const expectedTarget = {
  image: { kind: 'kernel', mapping: 'unique', byte: 'unavailable', coverage: 'partial' },
  null: { kind: 'zero', mapping: 'missing', byte: 'not_checked', coverage: 'complete' },
  captured: { kind: 'kernel', mapping: 'missing', byte: 'captured', coverage: 'complete' }
} as const

// 此题只有三份无符号的 0x7E 合成材料。即使业务投影将来新增了字段，也要先复核再放行。
const id = z.enum(['A', 'B', 'C'])
const ref = z.string().regex(/^E\d{3,}$/)
const moduleId = z.string().regex(/^MOD_\d+$/)
const thread = z.string().regex(/^(?:current|exception|T\d+)$/)
const count = z.int().min(0).max(65536)
const coverage = z.enum(['complete', 'partial', 'absent', 'failed', 'cancelled'])
const op = z.enum(['threads', 'stack', 'lookup', 'module', 'faultDetails', 'fault', 'exception'])
const mapping = z.enum(['unique', 'missing', 'ambiguous', 'partial'])
const sample = z.strictObject({
  sample: id,
  status: z.enum(['ready', 'partial']),
  ref,
  code: z.literal('0x7E'),
  localModulesCoverage: z.literal('complete'),
  omitted: z.strictObject({ modules: count, stacks: count, checks: count, attempts: count, threads: count }),
  fault: z.strictObject({
    ref,
    module: moduleId,
    mapping: z.literal('unique'),
    context: z.literal('match'),
    record: z.literal('match'),
    accessStatus: z.literal('verified'),
    access: z.literal('write'),
    targetClass: z.enum(['kernel', 'zero']).optional(),
    targetMapping: mapping.optional(),
    targetModule: moduleId.optional(),
    targetByte: z.enum(['captured', 'unavailable', 'not_checked']).optional()
  }),
  modules: z.array(
    z.strictObject({
      module: moduleId,
      ref,
      types: z.boolean().optional(),
      symbols: z.enum([
        'not_attempted',
        'deferred',
        'no_identity',
        'not_found',
        'mismatch',
        'exports',
        'matched',
        'unverified',
        'error',
        'unloaded'
      ])
    })
  ),
  stacks: z.array(
    z.strictObject({
      ref,
      thread: thread.optional(),
      coverage,
      truncated: z.boolean(),
      paths: z.array(moduleId.nullable())
    })
  ),
  threads: z
    .strictObject({
      scope: z.enum(['current_only', 'process_list', 'known_only', 'unavailable']),
      ref,
      read: count,
      more: z.boolean(),
      rows: z.array(
        z.strictObject({ thread, ref, current: z.boolean(), state: count.optional(), waitReason: count.optional() })
      )
    })
    .optional(),
  otherThreadFrame: z.strictObject({ thread, module: moduleId, index: count, refs: z.array(ref) }).optional(),
  checks: z.array(z.strictObject({ ref, kind: z.literal('field'), found: z.literal(true) })),
  attempts: z.array(z.strictObject({ op, ref, coverage }))
})
const pair = z.strictObject({
  pair: z.enum(['AB', 'AC', 'BC']),
  decision: z.enum(['similar', 'joint', 'unknown', 'separate']),
  refs: z.array(ref),
  fault: z.strictObject({
    imageCompatible: z.boolean(),
    rvaAligned: z.boolean(),
    statusAligned: z.boolean(),
    accessAligned: z.boolean(),
    targetClassAligned: z.boolean().optional(),
    targetNameAligned: z.boolean().optional()
  }),
  access: z
    .strictObject({
      refs: z.array(ref),
      sameSiteAndOperation: z.boolean(),
      sameLowOffset: z.boolean().optional(),
      leftTargetAtRightIP: z.boolean().optional(),
      rightTargetAtLeftIP: z.boolean().optional()
    })
    .optional()
})
const packet = z.strictObject({
  source: z.literal('local'),
  goal: z.literal('按异常访问位置选择对照'),
  question: z.literal(goal).optional(),
  samples: z.array(sample).length(3),
  pairs: z.array(pair).length(3),
  history: z.array(z.never()).length(0),
  tools: z.strictObject({
    threads: z
      .literal('枚举可见线程及覆盖，可有状态和等待原因。列表可能不全，不能代替对指定线程对象的直接核查。')
      .optional(),
    stack: z.literal('已在索引中的线程可尝试展开栈帧，不能推出历史时序').optional(),
    faultDetails: z.literal('核实异常访问目标、模块映射、字节覆盖和适用的调入状态').optional(),
    lookup: z.literal('检查符号是否能解析公开类型的字段，不能读取该对象的运行值').optional(),
    module: z.literal('核实符号和映像信息，不证明该模块在现场执行').optional()
  }),
  recent: z.array(
    z.strictObject({ sample: id, op, refs: z.array(ref), source: z.enum(['existing', 'new', 'denied']) })
  ),
  limits: z.strictObject({ requestsIncludingThis: count, actions: count, choose: count }),
  choices: z.array(
    z.strictObject({
      id: z.string().regex(/^K\d+$/),
      description: z
        .string()
        .regex(
          /^(?:按目标选择|[ABC] · (?:操作|线程|路径|类型|版本)固定检查|[ABC] \/ [ABC] · (?:操作|线程|路径|类型|版本)对照)$/
        ),
      actions: z.array(
        z.strictObject({
          sample: id,
          op,
          module: moduleId.optional(),
          thread: thread.optional(),
          offset: count.optional(),
          field: z.enum(['_EXCEPTION_RECORD.ExceptionAddress', '_CONTEXT.Rip']).optional()
        })
      )
    })
  )
})

/** 先验收授权范围，再把摘要交给评分器。原文授权模式也只接受产品预设的同一句话。 */
export function branchContext(body: string, question: boolean) {
  const envelope = JSON.parse(body)
  const messages = envelope.messages
  if (
    Object.keys(envelope).some(
      (k) =>
        ![
          'model',
          'messages',
          'tools',
          'format',
          'stream',
          'think',
          'truncate',
          'shift',
          'options',
          'response_format',
          'max_tokens'
        ].includes(k)
    ) ||
    !Array.isArray(messages) ||
    messages.length !== 2 ||
    messages[0]?.role !== 'system' ||
    messages.some((m) => Object.keys(m).some((k) => k !== 'role' && k !== 'content')) ||
    typeof messages[0]?.content !== 'string' ||
    messages[0].content.includes(goal) ||
    messages[1]?.role !== 'user' ||
    typeof messages[1].content !== 'string' ||
    /TRACE_PRIVATE|ExampleIO|ntoskrnl|ntkrnlmp|\.(?:dmp|pdb|sys|exe|dll)\b|0xffff|peer-[123]-v1|relocated|same-site|"(?:expected|scenario|branch|path|version|build)"\s*:/i.test(
      body
    )
  )
    throw Error('分支试验请求越界')
  const encoded = messages[1].content
  const data = JSON.parse(encoded)
  const parsed = packet.safeParse(data)
  if (!parsed.success)
    throw Error('投影格式错误 ' + parsed.error.issues.map((e) => e.path.join('.') + ' ' + e.code).join(', '))
  const selected = new Set(parsed.data.choices.flatMap((c) => c.actions.map((a) => a.op)))
  if (
    parsed.data.samples.map((s) => s.sample).join('') !== 'ABC' ||
    Object.keys(parsed.data.tools).some((k) => !selected.has(k as z.infer<typeof op>)) ||
    parsed.data.pairs.map((p) => p.pair).join() !== 'AB,AC,BC' ||
    (data.question !== undefined) !== question
  )
    throw Error('分支试验未通过投影校验')
  // 共用评测的匿名检查始终开启。固定题原文另行验证，字节数及收据摘要仍以实际完整预览为准。
  const { question: _fixed, ...anonymous } = data
  const { choices: _choices, limits: _limits, ...facts } = data
  const context = measure(
    question
      ? JSON.stringify({ ...envelope, messages: [messages[0], { role: 'user', content: JSON.stringify(anonymous) }] })
      : body,
    false
  )
  const { samples, pairs } = parsed.data
  return {
    ...context,
    bytes: Buffer.byteLength(body),
    contextBytes: Buffer.byteLength(encoded),
    sha256: sha(body),
    factDigest: sha(JSON.stringify(facts)),
    observations: samples.flatMap((s) =>
      s.fault.targetClass
        ? [
            {
              sample: s.sample,
              ref: s.fault.ref,
              kind: s.fault.targetClass,
              mapping: s.fault.targetMapping,
              byte: s.fault.targetByte
            }
          ]
        : []
    ),
    alignments: pairs
      .filter((p) => p.access)
      .map((p) => ({
        pair: p.pair,
        sameSite: p.access!.sameSiteAndOperation,
        targetAtPeer: p.access!.leftTargetAtRightIP,
        reverse: p.access!.rightTargetAtLeftIP,
        sameLow: p.access!.sameLowOffset,
        refs: p.access!.refs
      }))
  }
}
export type BranchContext = ReturnType<typeof branchContext>
