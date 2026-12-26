import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { options } from '../scripts/v2-eval/design'
import { ModelGateway, ModelGatewayError, type ModelErrorCode } from '../src/main/v2/models'
import { decode, encode, usageOf } from '../src/main/v2/models/protocol'
import type { ModelProfile } from '../src/shared/v2/model'

const native: ModelProfile = {
  provider: 'ollama',
  baseUrl: 'http://127.0.0.1:11434',
  model: 'synthetic',
  protocol: 'ollama',
  timeoutMs: 5000
}
const input = { system: '按格式回复', user: '仅使用合成数据', maxOutputTokens: 641 }
const pick = {
  name: 'pick',
  description: '选择',
  parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }
}
const rejected = (code: ModelErrorCode) => (e: unknown) => e instanceof ModelGatewayError && e.code === code
const result = (content: string, calls?: unknown) => ({
  message: { role: 'assistant', content, thinking: '不可注入回复或记录', tool_calls: calls },
  done: true,
  done_reason: 'stop',
  prompt_eval_count: 12,
  eval_count: 7
})
async function gateway(t: TestContext, fetch: typeof globalThis.fetch) {
  const directory = await mkdtemp(join(tmpdir(), 'kda-ollama-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return new ModelGateway({ directory, fetch })
}

test('原生服务只发到声明的回环根地址，合成探针验证函数和 schema。预览与单次发送内容完全一致', async (t) => {
  const raw: string[] = []
  const model = await gateway(t, async (url, init) => {
    assert.equal(url, native.baseUrl + '/api/chat')
    assert.equal(init?.redirect, 'manual')
    assert.equal(new Headers(init?.headers).has('Authorization'), false)
    assert.equal(init?.method, 'POST')
    const body = JSON.parse(String(init?.body))
    raw.push(String(init?.body))
    assert.equal(body.stream, false)
    assert.equal(body.think, false)
    assert.equal(body.truncate, false)
    assert.equal(body.shift, false)
    assert.equal(body.max_tokens, undefined)
    assert.equal(body.options.num_ctx, 12288)
    assert.equal(body.options.temperature, 0)
    const tool = body.tools?.[0]?.function
    const code = (tool?.parameters ?? body.format)?.properties?.check?.enum?.[0]
    const args = code ? { check: code } : { id: 'A' }
    return Response.json(
      tool ? result('', [{ function: { name: tool.name, arguments: args } }]) : result(JSON.stringify(args))
    )
  })
  await model.saveSettings(native)
  await assert.rejects(model.prepare(input), rejected('untested'))
  assert.equal(raw.length, 0)
  const caps = (await model.testConnection()).capabilities
  assert.equal(caps?.protocol, 'ollama')
  assert.equal(caps?.tools, true)
  assert.equal(caps?.structured, true)
  assert.equal(caps?.probes.length, 3)
  const plan = await model.prepare({ ...input, tools: [pick] })
  const next = await model.prepare({ ...input, responseSchema: { name: 'choice', schema: pick.parameters } })
  assert.equal(raw.length, 3)
  const reply = await model.send(plan)
  assert.deepEqual(reply.toolCalls, [{ name: 'pick', arguments: { id: 'A' } }])
  assert.equal(reply.text, '')
  assert(!JSON.stringify(reply).includes('不可注入'))
  assert.deepEqual(reply.usage, { inputTokens: 12, outputTokens: 7, totalTokens: 19 })
  await assert.rejects(model.send(plan), rejected('stale'))
  const data = await model.send(next)
  assert.deepEqual(JSON.parse(data.text), { id: 'A' })
  assert.deepEqual(JSON.parse(next.preview.body).format, pick.parameters)
  for (const [i, prepared] of [plan, next].entries()) {
    assert.equal(raw[i + 3], prepared.preview.body)
    assert.equal(
      prepared.preview.bodySha256,
      createHash('sha256')
        .update(raw[i + 3]!)
        .digest('hex')
    )
    assert.equal(prepared.preview.bytes, Buffer.byteLength(raw[i + 3]!))
    assert.equal(JSON.parse(raw[i + 3]!).options.num_predict, 641)
  }
})

test('拒绝原生协议误配、非回环和根目录外路径，显式选择失败时不得切换协议', async (t) => {
  let requests = 0
  const model = await gateway(t, async () => {
    requests++
    return new Response(null, { status: 404 })
  })
  for (const edit of [
    { provider: 'compatible' as const },
    { provider: 'lmstudio' as const },
    { baseUrl: 'https://example.invalid' },
    { baseUrl: native.baseUrl + '/v1' },
    { baseUrl: native.baseUrl + '/api/chat' },
    { baseUrl: native.baseUrl + '?key=x' }
  ])
    await assert.rejects(model.saveSettings({ ...native, ...edit }), rejected('invalid_endpoint'))
  assert.equal(requests, 0)
  const profile = await model.saveSettings({ ...native, baseUrl: 'http://localhost:11434/' })
  assert.equal(profile.baseUrl, native.baseUrl)
  await assert.rejects(model.testConnection(), rejected('http'))
  assert.equal(requests, 1)
})

test('截断、错误角色、未知函数等响应不可作为有效决策，缺失计数保持未知', () => {
  const wire = encode(native, 'ollama', 'tools', { ...input, tools: [pick] })
  const ok = result('', [{ function: { name: pick.name, arguments: { id: 'A' } } }])
  for (const extra of [{ done: false }, { done_reason: 'length' }])
    assert.throws(() => decode({ ...ok, ...extra }, wire), rejected('incomplete'))
  for (const data of [
    { ...ok, done_reason: 'timeout' },
    result(''),
    result('text', {}),
    { ...ok, message: { ...ok.message, role: 'user' } },
    result('', [{ function: { name: 'extra', arguments: {} } }]),
    result('', [{ function: { name: 'pick', arguments: [] } }])
  ])
    assert.throws(() => decode(data, wire), rejected('invalid_response'))
  assert.deepEqual(usageOf({ eval_count: 8, prompt_eval_count: -1, usage: { total_tokens: 10 } }, 'ollama'), {
    inputTokens: null,
    outputTokens: 8,
    totalTokens: null
  })
  assert.equal(JSON.parse(encode(native, 'ollama', 'json', input).body).format, 'json')
  assert.throws(
    () => encode({ ...native, provider: 'openai' }, 'ollama', 'text', input),
    rejected('invalid_request')
  )
  assert.equal(JSON.parse(encode(native, 'chat', 'text', input).body).options, undefined)
})

test('实验不隐式唤起服务。原生请求需要独立开关、合成授权和数字回环地址', () => {
  const args = ['--ollama-native', '--model', native.model, '--allow-synthetic', '--local-model', native.baseUrl]
  assert.deepEqual(options(args).local, { model: native.model, endpoint: native.baseUrl, nativeChat: true })
  assert.equal(options([]).local, undefined)
  for (const invalid of [
    ['--ollama-native'],
    [...args, '--ollama-native'],
    args.filter((x) => x !== '--allow-synthetic'),
    ...['/v1', '/', '/api/chat', ':3'].map((x) => [...args.slice(0, -1), native.baseUrl + x]),
    [...args.slice(0, -1), 'http://localhost:11434']
  ])
    assert.throws(() => options(invalid))
})
