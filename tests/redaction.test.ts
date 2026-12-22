import assert from 'node:assert/strict'
import test from 'node:test'
import { redactEvidence, redactText } from '../src/main/redaction'
import { evidence } from './fixtures'

test('脱敏用户名、SID、机器名、IP、邮箱和路径', () => {
  const result = redactText([
    'Computer Name: SECRET-PC',
    'S-1-5-21-111111-222222-333333-1001',
    'alice@example.invalid 192.0.2.24',
    'C:\\Users\\Alice\\Desktop\\private.txt',
    '\\\\server\\share\\secret.bin'
  ].join('\n'))
  assert.doesNotMatch(result, /SECRET-PC|Alice|alice@example|192\.0\.2|111111|server\\share/i)
  assert.match(result, /\[MACHINE_REDACTED\]/)
  assert.match(result, /\[SID_REDACTED\]/)
  assert.match(result, /\[EMAIL_REDACTED\]/)
  assert.match(result, /\[IP_REDACTED\]/)
  assert.match(result, /\[PATH_\d{3}:/)
})

test('同一内存地址跨证据使用稳定别名', () => {
  const raw = 'ffff800012345678'
  const result = redactEvidence([
    evidence({ id: 'ev-001', content: `frame ${raw}` }),
    evidence({ id: 'ev-002', content: `owner ${raw}` })
  ])
  assert.match(result[0]!.redactedContent, /\[ADDR_001\]/)
  assert.match(result[1]!.redactedContent, /\[ADDR_001\]/)
  assert.doesNotMatch(result[0]!.redactedContent, new RegExp(raw, 'i'))
})
