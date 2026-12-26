import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ModelGateway, ModelGatewayError } from '../src/main/v2/models'

test('本机合成 HTTP 服务收到的正文与预览逐字节一致，307 不跟随任何跳转', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'kda-loopback-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const received: Array<{ path: string; bytes: Buffer; auth?: string }> = []
  let redirect = false
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk)
    const bytes = Buffer.concat(chunks)
    received.push({ path: request.url || '', bytes, auth: request.headers.authorization })
    if (redirect) {
      response.writeHead(307, { location: '/not-allowed' })
      response.end()
      return
    }
    const body = JSON.parse(bytes.toString('utf8'))
    if (body.tools || body.response_format) {
      response.writeHead(422)
      response.end()
      return
    }
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: '合成响应' }, finish_reason: 'stop' }]
    }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const address = server.address()
  assert(address && typeof address !== 'string' && address.address === '127.0.0.1')
  const baseUrl = 'http://127.0.0.1:' + address.port + '/v1'
  const gateway = new ModelGateway({ directory })
  const apiKey = randomUUID()
  await gateway.saveSettings({
    provider: 'lmstudio', model: 'synthetic', protocol: 'chat', timeoutMs: 5000, baseUrl, apiKey, keyMode: 'memory'
  })
  const settings = await gateway.testConnection()
  assert.equal(settings.capabilities?.tools, false)
  assert.equal(settings.capabilities?.structured, false)
  assert.equal(settings.capabilities?.jsonMode, false)
  const question = { system: '合成任务', user: '多行“模拟样本”\n📄' }
  const prepared = await gateway.prepare(question)
  assert.equal(received.length, 4)
  const reply = await gateway.send(prepared)
  assert.equal(reply.text, '合成响应')
  assert.deepEqual(received.at(-1)?.bytes, Buffer.from(prepared.preview.body))
  assert.equal(reply.receipt.bytes, received.at(-1)?.bytes.length)
  assert.equal(reply.receipt.usage.inputTokens, null)
  redirect = true
  const forbidden = await gateway.prepare(question)
  await assert.rejects(gateway.send(forbidden), (error: unknown) => {
    assert(error instanceof ModelGatewayError)
    assert.equal(error.code, 'redirect')
    assert.equal(error.receipt?.httpStatus, 307)
    return true
  })
  assert.equal(received.length, 6)
  assert(received.every(r => r.path === '/v1/chat/completions' && r.auth === 'Bearer ' + apiKey))
})
