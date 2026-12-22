import assert from 'node:assert/strict'
import test from 'node:test'
import { KimiClient, readCompletion } from '../src/main/kimi-client'
import { buildLocalReport, mergeKimiAnalysis } from '../src/main/report'
import { evidence, fixedDump, hypothesis } from './fixtures'

test('SSE 处理跨包中文、CRLF、无终止换行与用量字段', async () => {
  const encoder = new TextEncoder()
  const events = [
    'data: {"choices":[{"delta":{"content":"待","reasoning_content":"not-for-report"}}]}',
    'data: {"choices":[{"delta":{"content":"复核"}}]}',
    'data: {"usage":{"total_tokens":24}}'
  ]
  const data = encoder.encode(events.join('\r\n\r\n'))
  const result = await readCompletion(new Response(new ReadableStream({
    start(controller) {
      for (let i = 0; i < data.length; i += 2) controller.enqueue(data.subarray(i, i + 2))
      controller.close()
    }
  }), { headers: { 'Content-Type': 'text/event-stream' } }))
  assert.deepEqual(result, { content: '待复核', usage: { total_tokens: 24 } })
})

test('普通 JSON 响应与结束标记均正确处理', async () => {
  const single = await readCompletion(new Response('{"choices":[{"message":{"content":"ok"}}]}'))
  assert.equal(single.content, 'ok')
  const stream = await readCompletion(new Response('data: [DONE]\n\ndata: invalid', { headers: { 'Content-Type': 'text/event-stream' } }))
  assert.equal(stream.content, '')
})

test('请求出错不记录服务商回显的内容，也不自动重发', async t => {
  let attempts = 0
  t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    attempts++
    assert.equal(options.redirect, 'error')
    assert.equal(options.body, '{}')
    return new Response('{"choices":[{"message":{"content":"invalid"}}]}')
  })
  const client = new KimiClient()
  await assert.rejects(client.analyze({
    key: 'test-only', body: '{}', signal: new AbortController().signal,
    preset: { id: 'kimi-code', name: 'Stub', baseUrl: 'https://example.invalid', defaultModel: 'k3' }
  }), /JSON/)
  assert.equal(attempts, 1)
  await assert.rejects(readCompletion(new Response('secret-echo', { status: 401 })),
    error => error instanceof Error && /401/.test(error.message) && !error.message.includes('secret-echo'))
})

test('不接受流截断与损坏的响应', async () => {
  await assert.rejects(readCompletion(new Response('{"choices":[{"finish_reason":"length"}]}')), /长度/)
  await assert.rejects(readCompletion(new Response('data: {bad', { headers: { 'content-type': 'text/event-stream' } })), /格式/)
})

test('即使证据存在本地，未发送也不得引用。符号缺失时限制最高置信度', () => {
  const report = buildLocalReport('test', fixedDump, [evidence(), evidence({ id: 'ev-002' })])
  const analysis = {
    rootCause: { title: '候选', confidence: 'high' as const, explanation: '说明', evidenceIds: ['ev-001'] },
    summary: '概述', uncertainties: [], contributingFactors: [], remediation: [],
    hypotheses: [hypothesis({ evidenceIds: ['ev-002'] })]
  }
  const usage = { providerId: 'kimi-code' as const, model: 'k3' }
  assert.throws(() => mergeKimiAnalysis(report, analysis, usage, ['ev-001']), /不存在的证据/)
  const valid = mergeKimiAnalysis(report, analysis, usage, ['ev-001', 'ev-002'])
  assert.equal(valid.rootCause.confidence, 'medium')
  assert.ok(valid.uncertainties.length > 0)
  assert.throws(() => mergeKimiAnalysis(report, { ...analysis, hypotheses: [hypothesis({ evidenceIds: [] })] }, usage))
})
