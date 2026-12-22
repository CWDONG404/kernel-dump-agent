import assert from 'node:assert/strict'
import test from 'node:test'
import { buildKimiRequest } from '../src/main/kimi-client'
import { evidence, fixedSettings } from './fixtures'

test('云端正文只包含脱敏字段，不包含原始证据', () => {
  const item = evidence({
    content: 'C:\\Users\\Alice\\secret ffff800012345678',
    redactedContent: '[PATH_001:secret] [ADDR_001]'
  })
  const request = buildKimiRequest('kimi-open-cn', 'kimi-k3', fixedSettings, [item])
  const serialized = JSON.stringify(request)
  assert.doesNotMatch(serialized, /Alice|ffff800012345678/)
  assert.match(serialized, /PATH_001/)
  assert.equal(request.stream, true)
  assert.equal(request.reasoning_effort, 'high')
  assert.equal(request.response_format?.['type'], 'json_schema')
})

test('Kimi Code 能力探测路径不强制 JSON Schema 或工具调用', () => {
  const request = buildKimiRequest('kimi-code', 'k3', fixedSettings, [evidence()])
  assert.equal(request.response_format, undefined)
  assert.equal('tools' in request, false)
  assert.equal('tool_choice' in request, false)
})
