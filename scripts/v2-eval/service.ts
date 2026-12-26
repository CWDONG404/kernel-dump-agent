import { request } from 'node:http'
import { join } from 'node:path'
import { ModelGateway } from '../../src/main/v2/models'
import type { Plan } from '../../src/main/v2/planning'
import { simulatedGateway, type SyntheticInput } from '../v2-harness'
import { sha, type Loopback } from '../eval-lab/schema'

interface Packet extends Omit<SyntheticInput, 'samples'> {
  source: string
  limits: SyntheticInput['limits'] & { requestsIncludingThis: number }
  samples: (SyntheticInput['samples'][number] & {
    queue?: { binding?: string; owner?: string; source?: string }
    attempts: { op: string; ref: string; coverage: string }[]
    fault?: { ref: string; targetClass?: string; targetMapping?: string; targetModule?: string; module?: string }
    power?: {
      ref: string
      role?: string
      state?: number
      waitReason?: number
      layers: { current: boolean; target?: string }[]
    }
    omitted: Record<string, number>
    modules: { name?: string; version?: string }[]
  })[]
}
/** 同一个规则替身只看收到的菜单与事实，不知道用例、样本真值或当前策略。 */
export function choose(packet: SyntheticInput): Plan {
  const selected: string[] = []
  const taken = new Set<string>()
  const useful = packet.choices.filter(
    (k) => k.actions.length && k.actions.every((a) => ['wait', 'powerDetails', 'faultDetails'].includes(a.op))
  )
  for (const item of useful.sort((a, b) => b.actions.length - a.actions.length)) {
    if (selected.length >= packet.limits.choose || taken.size + item.actions.length > packet.limits.actions) continue
    if (item.actions.some((a) => taken.has(a.sample))) continue
    selected.push(item.id)
    for (const a of item.actions) taken.add(a.sample)
  }
  const refs = (packet as Packet).samples.map((s) => s.queue?.ref ?? s.fault?.ref ?? s.power?.ref ?? s.ref)
  return {
    hypothesis: '不同样本的操作条件可能不一致。',
    test: '核对请求交接、访问目标或电源操作的独立记录。',
    select: selected,
    refs,
    interpretation: '仅用于验证选择、取证和引用流程。这些线索不能单独确认责任，仍需对照复现。'
  }
}

// 只核对发给规划器的事实类别。请求中出现了 E 编号，不代表同时给出了支持判断的字段。
function visible(s: Packet['samples'][number]) {
  const f = s.fault,
    p = s.power
  if (s.queue) {
    const q = s.queue
    const attempt = s.attempts.find((a) => a.op === 'wait' && a.ref === q.ref)
    const bound =
      q.binding === 'linked' && q.owner && attempt?.coverage === 'complete' && ['queued', 'forwarded'].includes(q.state)
    const gap =
      q.binding === 'unknown' && q.state === 'unknown' && ['absent', 'partial'].includes(attempt?.coverage ?? '')
    if (q.source === 'replay' && (bound || gap)) return { sample: s.sample, ref: q.ref, fact: q.state }
    return
  }
  if (f?.targetClass === 'kernel' && f.targetMapping === 'unique' && f.targetModule && f.targetModule !== f.module)
    return { sample: s.sample, ref: f.ref, fact: 'image' }
  if (f?.targetClass === 'zero') return { sample: s.sample, ref: f.ref, fact: 'zero' }
  if (p?.role === 'pnp_lock_holder') {
    if (p.state === 5 && p.waitReason === 7) return { sample: s.sample, ref: p.ref, fact: 'waiting' }
    if (p.state === 2 && p.waitReason === undefined) return { sample: s.sample, ref: p.ref, fact: 'running' }
  }
  const target = p?.layers.find((l) => l.current)?.target
  if (p && target) return { sample: s.sample, ref: p.ref, fact: target }
}

// 仅把业务请求的计量和摘要带出本试次。预览校验失败时，不准将该包交给传输层。
export function measure(body: string, synthetic: boolean) {
  const encoded = JSON.parse(body).messages?.[1]?.content
  if (typeof encoded !== 'string') throw new Error('缺少结构化输入')
  const data: Packet = JSON.parse(encoded)
  if (
    data.source !== (synthetic ? 'synthetic' : 'local') ||
    /TRACE_PRIVATE|AsterFlt|OrbitBus|ExampleIO|HorizonHid|ntoskrnl|ntkrnlmp|\.(?:dmp|pdb|sys|exe|dll)\b|0xffff|22621|26100|requestThread|blockedThread|completionRoutine|accessAddress|\.tmp|"(?:name|version|build|question|path|branch|scenario|expected)"\s*:/i.test(
      encoded
    ) ||
    data.samples.some((s) => s.modules.some((m) => m.name !== undefined || m.version !== undefined))
  )
    throw new Error('合成匿名请求越界')
  const { choices, limits, ...facts } = data
  const refs = Array.from(new Set([...encoded.matchAll(/"(E\d{3,})"/g)].map((m) => m[1]!)))
  return {
    sha256: sha(body),
    bytes: Buffer.byteLength(body),
    contextBytes: Buffer.byteLength(encoded),
    factDigest: sha(JSON.stringify(facts)),
    refs,
    limits,
    choices: choices.length,
    visible: data.samples.map(visible).filter(Boolean),
    omitted: data.samples.map((s) => ({ sample: s.sample, ...s.omitted }))
  }
}
export type Context = ReturnType<typeof measure>

// 使用数字 IPv4 回环，绕开环境代理。只允许单一业务端点、无密钥 POST，不允许重定向。
function direct(local: Loopback, nativeChat: boolean): typeof fetch {
  const target = new URL(local.endpoint)
  const port = Number(target.port)
  const path = nativeChat ? '/api/chat' : '/v1/chat/completions'
  return async (url, init) => {
    if (
      url !== target.origin + path ||
      init?.method !== 'POST' ||
      typeof init.body !== 'string' ||
      init.redirect !== 'manual' ||
      new Headers(init.headers).has('authorization')
    )
      throw new Error('回环请求越界')
    const body = init.body
    return new Promise<Response>((done, fail) => {
      const req = request(
        {
          hostname: '127.0.0.1',
          port,
          path,
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          agent: false,
          signal: init.signal ?? undefined
        },
        (res) => {
          const parts: Buffer[] = []
          let size = 0
          res.on('error', fail)
          res.on('data', (part: Buffer) => {
            size += part.length
            if (size > 1024 * 1024) return res.destroy(new Error('响应超出限制'))
            parts.push(part)
          })
          res.on('end', () => {
            try {
              const status = res.statusCode ?? 502
              done(new Response([204, 205, 304].includes(status) ? null : Buffer.concat(parts), { status }))
            } catch (error) {
              fail(error)
            }
          })
        }
      )
      req.on('error', fail)
      req.end(body)
    })
  }
}

export async function service(root: string, local?: Loopback & { nativeChat?: boolean }) {
  if (!local) return simulatedGateway(choose)
  const model = new ModelGateway({ directory: join(root, 'model'), fetch: direct(local, !!local.nativeChat) })
  await model.saveSettings({
    provider: 'ollama',
    baseUrl: local.endpoint,
    model: local.model,
    protocol: local.nativeChat ? 'ollama' : 'chat',
    timeoutMs: 30000
  })
  await model.testConnection()
  return { model, close: async () => {} }
}
