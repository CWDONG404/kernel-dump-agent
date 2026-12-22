import assert from 'node:assert/strict'
import test from 'node:test'
import { assertTransition, canTransition } from '../src/main/state-machine'

test('允许本地报告、云端复核与回退路径', () => {
  assert.equal(canTransition('idle', 'local_scanning'), true)
  assert.equal(canTransition('local_scanning', 'awaiting_cloud_consent'), true)
  assert.equal(canTransition('awaiting_cloud_consent', 'cloud_analyzing'), true)
  assert.equal(canTransition('cloud_analyzing', 'verifying'), true)
  assert.equal(canTransition('verifying', 'completed_ai'), true)
  assert.equal(canTransition('verifying', 'completed_local'), true)
  assert.equal(canTransition('completed_local', 'cloud_analyzing'), true)
})

test('拒绝从终态重新进入本地扫描', () => {
  assert.equal(canTransition('completed_ai', 'local_scanning'), false)
  assert.throws(() => assertTransition('failed', 'cloud_analyzing'), /非法分析状态迁移/)
})
