import { strict as assert } from 'node:assert'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import {
  ModelGateway, ModelGatewayError, type KeyStorage, type ModelErrorCode, type ModelRequest
} from '../src/main/v2/models'
import { MODEL_PRESETS, type ModelProfile, type SaveModelSettings } from '../src/shared/v2/model'

const profile: ModelProfile = {
  provider: 'compatible', baseUrl: 'https://fixture.example.invalid/v1', model: 'fixture-model',
  protocol: 'auto', timeoutMs: 5000
}
const question = { system: '固定指示。', user: '纯合成样本 A。' }
const action = {
  name: 'review', description: 'Inspect the selected synthetic sample.',
  parameters: {
    type: 'object', properties: { sample: { type: 'string' } },
    additionalProperties: false, required: ['sample']
  }
}
const report = { name: 'report', schema: action.parameters }
const checkError = (code: ModelErrorCode) => (error: unknown) => error instanceof ModelGatewayError && error.code === code
const asJson = (value: unknown) => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } })
function answer(protocol: 'chat' | 'responses', content: string, names: string[] = []) {
  const calls = names.map((name, i) => ({
    name, arguments: name === 'confirm_connection' ? content : JSON.stringify({ sample: String(i) })
  }))
  return asJson(protocol === 'chat' ? {
    usage: { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 },
    choices: [{
      finish_reason: calls.length ? 'tool_calls' : 'stop',
      message: {
        role: 'assistant', content: calls.length ? null : content, reasoning_content: 'never-copy-this',
        tool_calls: calls.map(fn => ({ type: 'function', function: fn }))
      }
    }]
  } : {
    status: 'completed', usage: { input_tokens: 8, output_tokens: 3 },
    output: [
      { type: 'reasoning', summary: ['never-copy-this'] },
      ...calls.map(fn => ({ type: 'function_call', ...fn })),
      ...(!calls.length ? [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: content }] }] : [])
    ]
  })
}

interface Observed {
  url: string
  protocol: 'chat' | 'responses'
  raw: string
  init: RequestInit
}
type Fake = (call: Observed) => Response | Promise<Response>

function success(call: Observed) {
  const { raw, protocol } = call
  const data = JSON.parse(raw)
  const fn = data.tools?.[0]?.function ?? data.tools?.[0]
  const schema = data.response_format?.json_schema?.schema ?? data.text?.format?.schema
  if (fn?.name === 'confirm_connection') {
    return answer(protocol, JSON.stringify({ check: fn.parameters.properties.check.enum[0] }), [fn.name])
  }
  if (schema?.properties?.check) return answer(protocol, JSON.stringify({ check: schema.properties.check.enum[0] }))
  if (fn) return answer(protocol, '', [fn.name, fn.name])
  if (raw.includes('Synthetic connection check')) return answer(protocol, 'OK')
  return answer(protocol, JSON.stringify({ sample: 'A' }))
}

async function harness(t: TestContext, fake: Fake = success, safeStorage?: KeyStorage) {
  const directory = await mkdtemp(join(tmpdir(), 'kda-synthetic-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const calls: Observed[] = []
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = String(input)
    const protocol = url.endsWith('/responses') ? 'responses' : 'chat'
    const observed: Observed = { url, protocol, raw: String(init?.body), init: init ?? {} }
    calls.push(observed)
    return fake(observed)
  }
  const create = () => new ModelGateway({ directory, fetch, safeStorage })
  return { directory, create, gateway: create(), calls, file: join(directory, 'model-profile-v2.json') }
}

function mockStorage(): KeyStorage {
  const records = new Map<string, string>()
  return {
    async isAsyncEncryptionAvailable() { return true },
    async encryptStringAsync(plaintext) {
      const id = randomUUID()
      records.set(id, plaintext)
      return Buffer.from(id)
    },
    async decryptStringAsync(ciphertext) {
      const result = records.get(ciphertext.toString())
      if (!result) throw new Error('synthetic unrelated machine')
      return { result }
    }
  }
}

test('设置只接受允许字段，拒绝远程 HTTP、伪回环、误标服务、认证参数和协议后缀', async t => {
  const { gateway, calls } = await harness(t)
  const original = await gateway.getSettings()
  assert.equal(original.keyState, 'none')
  await assert.rejects(gateway.testConnection(), checkError('key_required'))
  const invalid = [
    'http://remote.example.invalid/v1', 'http://localhost.example.invalid:1234/v1',
    'http://127.1:2100/v1', 'http://2130706433/v1', 'http://[::ffff:127.0.0.1]/v1',
    'https://fixture.example.invalid/v1?token=example', 'https://fixture.example.invalid/v1#fragment',
    'https://guest@example.invalid/v1', 'https://fixture.example.invalid/../base',
    'https://fixture.example.invalid/v1/chat/completions', 'https://fixture.example.invalid/v1/responses',
    'https://fixture.example.invalid/v1%2Fother', 'file:///v1'
  ]
  for (const baseUrl of invalid) {
    await assert.rejects(gateway.saveSettings({ ...profile, baseUrl }), checkError('invalid_endpoint'))
  }
  for (const provider of ['openai', 'kimi', 'deepseek', 'ollama', 'lmstudio'] as const) {
    await assert.rejects(gateway.saveSettings({ ...profile, provider }), checkError('invalid_endpoint'))
  }
  for (const bad of [
    { timeoutMs: 0 }, { model: 'a\r\nb' }, { arbitraryField: 'x' }, { keyMode: 'memory' },
    { apiKey: randomUUID() }, { keyMode: 'remove', apiKey: randomUUID() },
    { keyMode: 'encrypted', apiKey: 'invalid\r\ncredential' }
  ]) {
    await assert.rejects(gateway.saveSettings({ ...profile, ...bad } as SaveModelSettings), checkError('invalid_settings'))
  }
  assert.deepEqual(await gateway.getSettings(), original)
  const localhost = await gateway.saveSettings({ ...profile, provider: 'ollama', baseUrl: 'http://localhost:11434/v1/' })
  assert.equal(localhost.baseUrl, MODEL_PRESETS.ollama.baseUrl)
  const v6 = await gateway.saveSettings({ ...profile, provider: 'lmstudio', baseUrl: 'http://[::1]:1234/v1/' })
  assert.equal(v6.baseUrl, 'http://[::1]:1234/v1')
  assert.equal(calls.length, 0)
})

test('内存密钥不落盘，同一配置稳定，换端点、密钥或重启后旧授权失效', async t => {
  const { gateway, create, calls, file } = await harness(t)
  const apiKey = randomUUID()
  const first = await gateway.saveSettings({ ...profile, apiKey, keyMode: 'memory' })
  assert.equal(first.keyState, 'memory')
  assert(!JSON.stringify(first).includes(apiKey))
  assert(!(await readFile(file, 'utf8')).includes(apiKey))
  const restarted = await create().getSettings()
  assert.equal(restarted.keyState, 'none')
  assert.notEqual(restarted.configId, first.configId)
  assert.equal((await gateway.saveSettings({ ...profile })).configId, first.configId)
  assert.equal((await gateway.saveSettings({ ...profile, apiKey, keyMode: 'memory' })).configId, first.configId)
  const second = await gateway.saveSettings({ ...profile, apiKey: randomUUID(), keyMode: 'memory' })
  assert.notEqual(second.configId, first.configId)
  const changed = await gateway.saveSettings({ ...profile, baseUrl: 'https://fixture.example.invalid/v2' })
  assert.equal(changed.keyState, 'none')
  assert.notEqual(changed.configId, second.configId)
  await gateway.testConnection()
  assert(calls.every(c => !new Headers(c.init.headers).has('Authorization')))
})

test('加密密钥重启可用，保存并发串行处理，篡改绑定后拒绝发送，移除密钥恢复', async t => {
  const { gateway, create, file, calls } = await harness(t, success, mockStorage())
  const apiKey = randomUUID()
  const [one, two] = await Promise.all([
    gateway.saveSettings({ ...profile, apiKey, keyMode: 'encrypted' }),
    gateway.saveSettings({ ...profile, model: 'new-model' })
  ])
  assert.notEqual(one.configId, two.configId)
  assert.equal(two.keyState, 'encrypted')
  assert.deepEqual(await create().getSettings(), two)
  await create().testConnection()
  assert(calls.every(c => new Headers(c.init.headers).get('Authorization') === 'Bearer ' + apiKey))
  const raw = await readFile(file, 'utf8')
  assert(!raw.includes(apiKey))
  const stored = JSON.parse(raw)
  stored.profile.baseUrl = 'https://other.example.invalid/v1'
  await writeFile(file, JSON.stringify(stored))
  const locked = create()
  assert.equal((await locked.getSettings()).keyState, 'locked')
  await assert.rejects(locked.testConnection(), checkError('key_unavailable'))
  assert.equal(calls.length, 3)
  const reset = await locked.saveSettings({ ...profile, keyMode: 'remove' })
  assert.equal(reset.keyState, 'none')
  assert.deepEqual(await create().getSettings(), reset)
})

test('不可加密时明确失败，绝不回退为明文或内存保存，损坏配置不可自动覆盖', async t => {
  const { gateway, create, file, calls } = await harness(t)
  await assert.rejects(gateway.saveSettings({ ...profile, keyMode: 'encrypted', apiKey: randomUUID() }), checkError('key_unavailable'))
  assert.equal((await gateway.getSettings()).keyState, 'none')
  await writeFile(file, 'corrupt fixture')
  await assert.rejects(create().saveSettings(profile), checkError('settings_unavailable'))
  assert.equal(await readFile(file, 'utf8'), 'corrupt fixture')
  assert.equal(calls.length, 0)
})

for (const protocol of ['chat', 'responses'] as const) {
  test(protocol + ' 主动验证工具和结构化输出，准备、预览、单次发送与账目逐字节一致', async t => {
    const { gateway, calls } = await harness(t)
    const apiKey = randomUUID()
    const saved = await gateway.saveSettings({ ...profile, protocol, apiKey, keyMode: 'memory' })
    await assert.rejects(gateway.prepare(question), checkError('untested'))
    assert.equal(calls.length, 0)
    const { capabilities } = await gateway.testConnection()
    assert.equal(capabilities?.tools, true)
    assert.equal(capabilities?.structured, true)
    assert.equal(capabilities?.probes.length, 3)
    assert.equal(calls.length, 3)
    assert(calls.every(c => !c.raw.includes(question.user)))
    capabilities.tools = false
    const prepared = await gateway.prepare({ ...question, tools: [action], maxOutputTokens: 128 })
    assert.equal(calls.length, 3)
    const { preview } = prepared
    assert(Object.isFrozen(prepared) && Object.isFrozen(preview))
    assert.equal(preview.configId, saved.configId)
    assert.equal(preview.protocol, protocol)
    assert.equal(preview.mode, 'tools')
    assert.equal(preview.bytes, Buffer.byteLength(preview.body))
    assert.equal(preview.bodySha256, createHash('sha256').update(preview.body).digest('hex'))
    assert(!JSON.stringify(preview).includes(apiKey))
    await assert.rejects(gateway.send(structuredClone(prepared)), checkError('stale'))
    const pending = gateway.send(prepared)
    await assert.rejects(gateway.send(prepared), checkError('stale'))
    const result = await pending
    assert.deepEqual(result.toolCalls, [
      { name: 'review', arguments: { sample: '0' } }, { name: 'review', arguments: { sample: '1' } }
    ])
    assert.deepEqual(result.usage, { inputTokens: 8, outputTokens: 3, totalTokens: 11 })
    assert(!JSON.stringify(result).includes('never-copy-this'))
    assert(!JSON.stringify(result.receipt).includes(question.user))
    assert(!JSON.stringify(result).includes(apiKey))
    assert.equal(result.receipt.requestId, preview.requestId)
    assert.equal(result.receipt.outcome, 'success')
    assert.equal(result.receipt.dispatched, true)
    assert.equal(result.receipt.httpStatus, 200)
    const sent = calls.at(-1)!
    assert.equal(sent.raw, preview.body)
    assert.equal(sent.url, preview.endpoint)
    assert.equal(sent.init.redirect, 'manual')
    assert.equal(sent.init.credentials, 'omit')
    assert.equal(new Headers(sent.init.headers).get('Authorization'), 'Bearer ' + apiKey)
    const body = JSON.parse(sent.raw)
    if (protocol === 'chat') {
      assert.equal(body.max_tokens, 128)
      assert.deepEqual(body.tools[0].function, action)
      assert.deepEqual(body.messages, [{ role: 'system', content: question.system }, { role: 'user', content: question.user }])
    } else {
      assert.equal(body.store, false)
      assert.equal(body.max_output_tokens, 128)
      assert.equal(body.tools[0].name, action.name)
      assert.equal(body.input, question.user)
      assert.equal(body.instructions, question.system)
    }
    const structured = await gateway.prepare({ ...question, responseSchema: report })
    const schemaBody = JSON.parse(structured.preview.body)
    const format = protocol === 'chat' ? schemaBody.response_format.json_schema : schemaBody.text.format
    assert.deepEqual(format.schema, report.schema)
    assert.equal(format.strict, true)
    assert.equal((await gateway.send(structured)).text, '{"sample":"A"}')
    assert.equal(calls.length, 5)
  })
}

test('端点及协议不可在预览后更换，重新探测亦使旧预览失效', async t => {
  const { gateway, calls } = await harness(t)
  await gateway.saveSettings(profile)
  await gateway.testConnection()
  const before = await gateway.prepare(question)
  await gateway.testConnection()
  await assert.rejects(gateway.send(before), checkError('stale'))
  const next = await gateway.prepare(question)
  const settings = await gateway.saveSettings({ ...profile, protocol: 'responses' })
  assert.equal(settings.capabilities, null)
  await assert.rejects(gateway.send(next), checkError('stale'))
  assert.equal(calls.length, 6)
})

test('模型请求只接受约定业务字段，不允许夹带请求参数、重复工具或循环结构', async t => {
  const { gateway, calls } = await harness(t)
  const apiKey = randomUUID()
  await gateway.saveSettings({ ...profile, keyMode: 'memory', apiKey })
  await gateway.testConnection()
  const cycle: Record<string, unknown> = { type: 'object' }
  cycle.child = cycle
  for (const input of [
    { ...question, baseUrl: 'https://example.invalid' }, { ...question, user: apiKey },
    { ...question, user: '你'.repeat(200_000) }, { ...question, maxOutputTokens: -1 },
    { ...question, tools: [action, action] }, { ...question, tools: [action], responseSchema: report },
    { ...question, tools: [{ ...action, command: 'forbidden' }] },
    { ...question, responseSchema: { name: 'x', schema: cycle } }
  ]) {
    await assert.rejects(gateway.prepare(input as ModelRequest), checkError('invalid_request'))
  }
  assert.equal(calls.length, 3)
})

for (const provider of ['openai', 'deepseek', 'kimi', 'ollama', 'lmstudio'] as const) {
  test(provider + ' 预设不更换域名和模型，使用明确配置的协议与令牌参数', async t => {
    const { gateway, calls } = await harness(t)
    const { baseUrl, model } = MODEL_PRESETS[provider]
    const local = ['ollama', 'lmstudio'].includes(provider)
    const selected = model || profile.model
    const auth = local ? {} : { keyMode: 'memory' as const, apiKey: randomUUID() }
    await gateway.saveSettings({ ...profile, provider, baseUrl, model: selected, ...auth })
    const tested = await gateway.testConnection()
    assert.equal(tested.capabilities?.protocol, provider === 'openai' ? 'responses' : 'chat')
    assert(calls.every(c => c.url.startsWith(baseUrl + '/') && JSON.parse(c.raw).model === selected))
    assert(calls.every(c => new Headers(c.init.headers).has('Authorization') === !local))
    if (provider === 'openai') {
      await gateway.saveSettings({ ...profile, provider, baseUrl, model, protocol: 'chat' })
      await gateway.testConnection()
      const chat = JSON.parse(calls.at(-1)!.raw)
      assert.equal(chat.store, false)
      assert.equal(chat.max_completion_tokens, 1024)
      assert.equal(chat.max_tokens, undefined)
    }
  })
}

for (const jsonAvailable of [true, false]) {
  test('探测识别伪工具、伪 schema，降级在预览中明示为 ' + (jsonAvailable ? 'json' : 'prompt'), async t => {
    const { gateway, calls } = await harness(t, call => {
      const body = JSON.parse(call.raw)
      if (call.protocol === 'chat') return new Response(null, { status: 405 })
      if (body.tools) return answer(call.protocol, '工具已执行')
      if (body.text?.format?.type === 'json_schema') return answer(call.protocol, '{"check":"guess"}')
      if (body.text?.format?.type === 'json_object') {
        if (!jsonAvailable) return new Response(null, { status: 400 })
        if (call.raw.includes('Synthetic connection check')) return answer(call.protocol, body.input.slice(body.input.indexOf('{')))
      }
      return success(call)
    })
    await gateway.saveSettings(profile)
    const { capabilities } = await gateway.testConnection()
    assert.equal(capabilities?.protocol, 'responses')
    assert.equal(capabilities?.tools, false)
    assert.equal(capabilities?.structured, false)
    assert.equal(capabilities?.jsonMode, jsonAvailable)
    assert.equal(capabilities?.probes.length, 5)
    await assert.rejects(gateway.prepare({ ...question, tools: [action] }), checkError('unsupported'))
    const prepared = await gateway.prepare({ ...question, responseSchema: report })
    assert.equal(prepared.preview.mode, jsonAvailable ? 'json' : 'prompt')
    assert.equal(prepared.preview.endpoint, profile.baseUrl + '/responses')
    const body = JSON.parse(prepared.preview.body)
    assert(body.instructions.includes(JSON.stringify(report.schema)))
    assert.equal((await gateway.send(prepared)).text, '{"sample":"A"}')
    assert.equal(calls.length, 6)
  })
}

test('认证失败、限流和重定向不探测其他地址，显式指定的协议不自动切换', async t => {
  let status = 403
  const { gateway, calls } = await harness(t, () => new Response('synthetic error', { status }))
  await gateway.saveSettings(profile)
  await assert.rejects(gateway.testConnection(), checkError('unauthorized'))
  status = 429
  await assert.rejects(gateway.testConnection(), checkError('rate_limit'))
  status = 307
  await assert.rejects(gateway.testConnection(), checkError('redirect'))
  status = 404
  await gateway.saveSettings({ ...profile, protocol: 'chat' })
  await assert.rejects(gateway.testConnection(), checkError('http'))
  assert.equal(calls.length, 4)
  assert(calls.every(c => c.url === profile.baseUrl + '/chat/completions'))
})

test('案件响应异常不重发、不泄露原文或密钥，保留可核对的失败和 token 记录', async t => {
  const apiKey = randomUUID()
  let reply: Fake = success
  const { gateway, calls } = await harness(t, c => reply(c))
  await gateway.saveSettings({ ...profile, apiKey, keyMode: 'memory' })
  await gateway.testConnection()
  const cases: Array<[ModelErrorCode, Fake, ModelRequest?, number?]> = [
    ['unauthorized', () => new Response(apiKey, { status: 401 })],
    ['http', () => new Response(question.user, { status: 404 })],
    ['redirect', () => new Response(null, { status: 308, headers: { location: 'https://other.example.invalid' } })],
    ['network', () => { throw new TypeError(apiKey + question.user) }],
    ['too_large', () => new Response('x', { headers: { 'Content-Length': String(2 ** 21) } })],
    ['too_large', () => new Response('x'.repeat(2 ** 20 + 1))],
    ['invalid_response', () => new Response('not JSON')],
    ['invalid_response', c => answer(c.protocol, apiKey), question, 11],
    ['invalid_response', c => answer(c.protocol, '', ['unoffered']), { ...question, tools: [action] }, 11],
    ['invalid_response', c => answer(c.protocol, 'malformed JSON'), { ...question, responseSchema: report }, 11],
    ['invalid_response', () => asJson({ choices: [{ finish_reason: 'stop', message: { content: '' } }] })],
    ['incomplete', () => asJson({ usage: { total_tokens: 99 }, choices: [{ finish_reason: 'length' }] }), question, 99],
    ['refused', () => asJson({ choices: [{ finish_reason: 'content_filter' }] })]
  ]
  for (const [code, testReply, input = question, total] of cases) {
    reply = testReply
    const prepared = await gateway.prepare(input)
    await assert.rejects(gateway.send(prepared), (error: unknown) => {
      assert(error instanceof ModelGatewayError)
      assert.equal(error.code, code)
      assert.equal(error.receipt?.outcome, 'failure')
      assert.equal(error.receipt?.requestId, prepared.preview.requestId)
      assert.equal(error.receipt?.usage.totalTokens, total ?? null)
      const visible = String(error) + JSON.stringify(error)
      assert(!visible.includes(apiKey) && !visible.includes(question.user))
      return true
    })
    await assert.rejects(gateway.send(prepared), checkError('stale'))
  }
  assert.equal(calls.length, 3 + cases.length)
})

test('发送前取消、读取中取消和不响应的传输均可终止，不把未知用量当作零', async t => {
  let hanging = false
  let cancelled = false
  let started!: () => void
  const start = new Promise<void>(resolve => { started = resolve })
  const { gateway, calls } = await harness(t, c => {
    if (!hanging) return success(c)
    return new Response(new ReadableStream<Uint8Array>({
      pull() { started() },
      cancel() { cancelled = true }
    }))
  })
  await gateway.saveSettings({ ...profile, timeoutMs: 1000 })
  await gateway.testConnection()
  hanging = true
  const controller = new AbortController()
  await assert.rejects(gateway.send(await gateway.prepare(question), AbortSignal.abort()), (error: unknown) => {
    assert(error instanceof ModelGatewayError)
    assert.equal(error.receipt?.outcome, 'cancelled')
    assert.equal(error.receipt?.dispatched, false)
    return true
  })
  assert.equal(calls.length, 3)
  const request = gateway.send(await gateway.prepare(question), controller.signal)
  await start
  await new Promise<void>(resolve => setImmediate(resolve))
  controller.abort()
  await assert.rejects(request, checkError('cancelled'))
  assert(cancelled)
  await assert.rejects(gateway.send(await gateway.prepare(question)), (error: unknown) => {
    assert(error instanceof ModelGatewayError)
    assert.equal(error.code, 'timeout')
    assert.equal(error.receipt?.outcome, 'timeout')
    assert.equal(error.receipt?.dispatched, true)
    assert.equal(error.receipt?.usage.totalTokens, null)
    return true
  })
  assert.equal(calls.length, 5)
})

test('测试中更换配置立即终止探测，不保留旧能力', async t => {
  let started!: () => void
  const start = new Promise<void>(resolve => { started = resolve })
  const { gateway, calls } = await harness(t, () => {
    started()
    return new Promise<Response>(() => {})
  })
  await gateway.saveSettings(profile)
  const active = assert.rejects(gateway.testConnection(), checkError('cancelled'))
  await start
  const current = await gateway.saveSettings({ ...profile, model: 'switch-model' })
  await active
  assert.equal(calls.length, 1)
  assert.equal(current.capabilities, null)
  await assert.rejects(gateway.prepare(question), checkError('untested'))
})
