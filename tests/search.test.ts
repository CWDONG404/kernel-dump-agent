import assert from 'node:assert/strict'
import test from 'node:test'
import { locateEvidence, MAX_HITS } from '../src/renderer/src/evidence-match'

test('按字面量查找地址和调试符号，大小写不敏感，匹配偏移可还原原文', () => {
  const text = '设备 🧪\r\n[addr_001] [ADDR_002]\nctx!F.oo+0x4\r\n[ADDR_001]'
  const { hits } = locateEvidence(text, ' [ADDR_001] ')
  assert.deepEqual(hits.map(hit => hit.line), [2, 4])
  assert.deepEqual(hits.map(hit => text.slice(hit.start, hit.end)), ['[addr_001]', '[ADDR_001]'])
  assert.equal(locateEvidence(text, 'ctx!F.oo+0x4').hits[0]?.line, 3)
  assert.equal(locateEvidence(text, '.*').hits.length, 0)
  assert.equal(locateEvidence(text, '  ').hits.length, 0)
  assert.equal(locateEvidence(text, 'a'.repeat(257)).hits.length, 0)
})

test('长日志定位到目标行，常见词的高亮数有上限', () => {
  const text = 'Worker thread\n'.repeat(1650) + 'FinalTestMarker'
  assert.equal(locateEvidence(text, 'finaltestmarker').hits[0]?.line, 1651)
  const common = locateEvidence(text, 'worker')
  assert.equal(common.hits.length, MAX_HITS)
  assert.equal(common.more, true)
  assert.equal(locateEvidence('a'.repeat(MAX_HITS), 'a').more, false)
})
