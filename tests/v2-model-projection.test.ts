import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { allowance, exercisePolicy, fresh, practice, simulatedGateway } from '../scripts/v2-harness'
import { Investigator, type InvestigationInput } from '../src/main/v2/agent'
import { ModelGateway } from '../src/main/v2/models'
import { focusOf, preparePlan } from '../src/main/v2/planning'
import { peerPrompt } from '../src/shared/v2/lab'
import { projectionVersion } from '../src/shared/v2/case'

const start: InvestigationInput = {
  scope: 'BC',
  method: 'model',
  goal: '请核对请求交接方向并尝试推翻共同解释',
  strategy: 'D3',
  grant: allowance
}

test('核对主题只能从有限词表选取，去掉模块文件名，研发交接不等于请求转发', () => {
  const topics = [
    '访问目标与范围',
    '请求的交接方向',
    '电源请求的目标状态',
    '相关线程的调度状态和等待原因',
    '调入失败的下层状态'
  ]
  assert.deepEqual(focusOf('核查访问目标、发送前、电源目标、锁主、下层状态。'), topics)
  for (const s of [
    '提交研发交接还缺什么？',
    '分析 queued.sys 和 InPage.sys',
    '请解释 "电源目标.sys"',
    '请核对未知事项'
  ])
    assert.equal(focusOf(s), undefined, s)
})

test('匿名投影只发送主题及可用操作说明，结构化引用与动作限定到本题的实际目录', async () => {
  const { file, collector } = await practice()
  const turn = await new Investigator(collector).ask({ ...start, goal: '为什么？', method: 'local' }, fresh())
  const active = { ...turn, goal: '比较 "AsterFlt.sys" 的请求交接记录和 "queued.sys"。不发送标记 8Qw09。' }
  const prepared = preparePlan(file, active, allowance.fields, false, 2, true)
  const packet = JSON.parse(prepared.request.user)
  assert.equal(packet.question, undefined)
  assert.deepEqual(packet.focus, ['请求的交接方向'])
  assert.doesNotMatch(JSON.stringify(prepared.request), /AsterFlt|queued\.sys|8Qw09|不发送标记/)
  assert.deepEqual(
    packet.samples.map((s: { sample: string }) => s.sample),
    ['B', 'C']
  )
  const ops = new Set(prepared.menu.flatMap((m) => m.items.map((i) => i.action.op)))
  assert(ops.has('wait'))
  const peer = preparePlan(file, { ...turn, goal: peerPrompt('B') }, allowance.fields, true, 8)
  assert.match(peer.request.system, /定向对照每次最多选一项/)
  assert.doesNotMatch(peer.request.system, /成对的同类检查尽量一次取全/)
  assert.equal(JSON.parse(peer.request.user).focus, undefined)
  assert.equal(
    peer.request.user,
    preparePlan(file, { ...turn, goal: peerPrompt('C') }, allowance.fields, true, 8).request.user
  )
  assert.deepEqual(new Set(Object.keys(packet.tools)), ops)
  const schema = prepared.request.responseSchema!.schema as typeof import('../src/main/v2/planning').planSchema & {
    properties: { refs: { items: { enum: string[] } }; select: { maxItems: number; items: { enum: string[] } } }
  }
  assert.deepEqual(schema.properties.refs.items.enum, [...prepared.refs])
  assert.deepEqual(
    schema.properties.select.items.enum,
    prepared.menu.map((m) => m.id)
  )
  assert.equal(schema.properties.select.maxItems, Math.min(2, prepared.menu.length))
  for (const s of file.evidence.filter((e) => e.target === 'A')) assert(!prepared.refs.has(s.id))
  const grouped = preparePlan(file, { ...active, strategy: 'B+' }, allowance.fields, false, 8, true)
  assert.equal((grouped.request.responseSchema!.schema as typeof schema).properties.select.maxItems, 1)
})

test('案件授权只剩一次时，预览和实发均展示真实剩余次数，取证后不声称模型已复核', async (t) => {
  const { collector, file } = await practice()
  const balance: number[] = []
  const service = await simulatedGateway((packet) => {
    balance.push(Reflect.get(packet.limits, 'requestsIncludingThis'))
    return exercisePolicy(packet)
  })
  t.after(service.close)
  const agent = new Investigator(collector, {
    model: service.model,
    consent: async (preview) => {
      assert.match(preview.payload ?? '', /requestsIncludingThis.+?1\b/)
      return true
    }
  })
  const turn = await agent.ask(
    { ...start, scope: 'C', goal: '核对请求是否已发送到下层', grant: { ...allowance, requests: 1 } },
    fresh()
  )
  assert.equal(turn.actions, 1)
  assert.equal(turn.calls, 1)
  assert.equal(file.sends.length, 1)
  assert.deepEqual(balance, [1])
  assert.match(turn.stop, /预算.*未经模型复核/)
  assert(turn.localRefs?.includes(file.samples[2]!.waits!.ref))
})

test('旧授权不覆盖新主题，撤销后不可用旧预算自动发送', async (t) => {
  const { file, collector } = await practice()
  const fake = await simulatedGateway()
  t.after(fake.close)
  const engine = new Investigator(collector, { model: fake.model, consent: async () => true })
  await engine.ask({ ...start, grant: { ...allowance, requests: 8, bytes: 160000 } }, fresh())
  assert.equal(file.grant?.projection, projectionVersion)
  assert(file.grant!.remaining > 0)
  delete file.grant!.projection
  const before = fake.bodies.length
  const follow = await engine.ask({ ...start, grant: undefined }, fresh())
  assert.equal(file.grant, undefined)
  assert.equal(follow.calls, 0)
  assert.equal(fake.bodies.length, before)
  assert.match(follow.stop, /授权/)
})

test('本机原生模型先选工具，获得新记录后可用有约束的结构化计划继续或停止，单纯解释直接复核', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'kda-step-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const modes: string[] = []
  const model = new ModelGateway({
    directory,
    fetch: async (_url, init) => {
      const req = JSON.parse(String(init?.body))
      const fn = req.tools?.[0]?.function
      const probe = (fn?.parameters ?? req.format)?.properties?.check?.enum?.[0]
      function respond(output: unknown) {
        const msg = fn
          ? { role: 'assistant', content: '', tool_calls: [{ function: { name: fn.name, arguments: output } }] }
          : { role: 'assistant', content: JSON.stringify(output) }
        return Response.json({
          message: msg,
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 240,
          eval_count: 70
        })
      }
      if (probe) return respond({ check: probe })
      if (!fn && !req.format) return respond('OK')
      const packet = JSON.parse(req.messages[1].content)
      const plan = exercisePolicy(packet)
      if (!fn) {
        assert(req.format.properties.refs.items.enum)
        assert(plan.refs.every((r) => req.format.properties.refs.items.enum.includes(r)))
      }
      modes.push(fn ? 'tools' : 'schema')
      return respond(plan)
    }
  })
  await model.saveSettings({
    provider: 'ollama',
    model: 'sim',
    baseUrl: 'http://127.0.0.1:11434',
    protocol: 'ollama',
    timeoutMs: 5000
  })
  await model.testConnection()
  const { collector } = await practice()
  const investigator = new Investigator(collector, { model, consent: async () => true })
  const turn = await investigator.ask(start, fresh())
  assert.deepEqual(modes, ['tools', 'schema', 'schema'], turn.stop)
  assert.equal(turn.actions, 2)
  assert.match(turn.stop, /模型停止/)
  modes.length = 0
  const explain = await investigator.ask({ ...start, goal: '为什么？' }, fresh())
  assert.deepEqual(modes, ['schema'], explain.stop)
  assert.equal(explain.actions, 0)
})
