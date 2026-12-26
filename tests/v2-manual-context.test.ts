import assert from 'node:assert/strict'
import test from 'node:test'
import { addSample, Journal, newCase } from '../src/main/v2/journal'
import { exerciseOpen } from '../src/main/v2/replay'
import { manualContext } from '../src/renderer/v2/manual-context'
import type { CaseFile, Target } from '../src/shared/v2/case'

function sampleFile() {
  const file = newCase('合成核对')
  const journal = new Journal(file)
  for (const id of ['A', 'B'] as const) {
    const sample = addSample(file, {
      name: id + '.dmp',
      path: 'NEVER-SHOW',
      bytes: 1,
      modified: 1,
      stamp: '',
      sha256: ''
    })
    const value = exerciseOpen(id)
    if (id === 'A') {
      value.code = 0x7e
      value.args = ['0xffffffffc0000005', '0xffff812300000123', '0xffff812300000124', '0xffff812300000125']
    }
    const row = journal.add(
      id,
      {
        op: 'open',
        source: 'dbgeng',
        title: '样本参数',
        detail: 'NEVER-SHOW',
        coverage: 'complete'
      },
      value
    )
    sample.open = { ref: row.id, value }
  }
  return file
}

test('切换样本时四参、证据标签和清单一并改变，保留完整 64 位原值和零值', () => {
  const file = sampleFile()
  const before = structuredClone(file)
  for (const id of ['A', 'B', 'A'] as const) {
    const open = file.samples.find((s) => s.id === id)!.open!
    const ctx = manualContext(file, id)
    assert.equal(ctx.ref, open.ref)
    assert.equal(ctx.code, id === 'A' ? '0x7E' : '0x9F')
    assert.deepEqual(ctx.args, open.value.args)
    assert.equal(ctx.notice, undefined)
    assert.doesNotMatch(JSON.stringify(ctx), /NEVER-SHOW/)
    assert.deepEqual(
      ctx.checks.map((check) => check.query),
      [
        '.bugcheck',
        'lm',
        'kv',
        ...(id === 'A'
          ? ['.exr ' + ctx.args[2], '.cxr ' + ctx.args[3], 'kv']
          : ['!irp ' + ctx.args[3], '!devstack ' + ctx.args[1]])
      ]
    )
  }
  assert.deepEqual(file, before)
  const live = file.samples[0]!.open!.value
  live.code = 0x141
  live.args = ['0x0', '0x0000000000000000', '0x2', '0x3']
  const view = manualContext(file, 'A')
  assert.equal(view.code, '0x141')
  assert.deepEqual(view.args, live.args)
  assert.doesNotMatch(JSON.stringify(view), /蓝屏|发生崩溃/)
})

test('记录失配、缺失、重号、跨代、未采用、回放或其他样本的引用都不能生成参数命令', () => {
  function reject(file: CaseFile, id: Target = 'A') {
    const ctx = manualContext(file, id)
    assert(!ctx.ref && !ctx.code && ctx.notice)
    assert.deepEqual(ctx.args, [undefined, undefined, undefined, undefined])
    assert.deepEqual(
      ctx.checks.map((c) => c.query),
      ['.bugcheck', 'lm', 'kv']
    )
    assert.doesNotMatch(JSON.stringify(ctx), /0xffff|完全一致/)
  }
  reject(sampleFile(), 'C')
  const invalid: ((file: CaseFile) => void)[] = [
    (f) => {
      delete f.samples[0]!.open
    },
    (f) => {
      f.samples[0]!.open!.ref = 'E002'
    },
    (f) => {
      f.evidence[0]!.target = 'B'
    },
    (f) => {
      f.evidence[0]!.epoch++
    },
    (f) => {
      f.samples[0]!.epoch++
    },
    (f) => {
      f.evidence[0]!.source = 'replay'
    },
    (f) => {
      f.evidence[0]!.coverage = 'failed'
    },
    (f) => {
      f.evidence[0]!.op = 'symbol-attempt-open'
    },
    (f) => {
      f.evidence[1]!.id = 'E001'
    },
    (f) => {
      f.samples[1]!.open!.ref = 'E001'
    },
    (f) => {
      f.replay = 'counterexample'
    }
  ]
  for (const change of invalid) {
    const file = sampleFile()
    change(file)
    reject(file)
  }
})

test('诊断码和四参不全时逐项标示缺口，仅保留原记录和通用命令', () => {
  const file = sampleFile()
  const value = file.samples[0]!.open!.value
  value.args[0] = '0x1;NEVER-SHOW'
  value.args.pop()
  const view = manualContext(file, 'A')
  assert.equal(view.ref, 'E001')
  assert.equal(view.code, '0x7E')
  assert.deepEqual(view.args, [undefined, '0xffff812300000123', '0xffff812300000124', undefined])
  assert(view.notice)
  assert.doesNotMatch(JSON.stringify(view), /NEVER-SHOW|完全一致/)
  assert.equal(view.checks.length, 3)
  value.code = 2 ** 32
  assert.equal(manualContext(file, 'A').code, undefined)
})

test('符号回退保留上次成功的记录并明示范围，恢复后对照栏与命令共同换代', () => {
  const file = sampleFile()
  const sample = file.samples[0]!
  const previous = sample.open!
  const journal = new Journal(file)
  const row = { source: 'dbgeng', title: '打开', detail: '', coverage: 'complete' } as const
  const value = exerciseOpen('C')
  journal.add('A', { ...row, op: 'symbol-attempt-open' }, value)
  sample.symbolSnapshot = { ref: 'E003', reason: 'NEVER-SHOW' }
  const retained = manualContext(file, 'A')
  assert.match(retained.notice!, /上次成功/)
  assert.doesNotMatch(JSON.stringify(retained), /NEVER-SHOW/)
  assert.equal(retained.ref, previous.ref)
  assert.deepEqual(retained.args, previous.value.args)
  sample.epoch++
  delete sample.symbolSnapshot
  const fresh = journal.add('A', { ...row, op: 'open', coverage: 'partial' }, previous.value)
  sample.open = { ref: fresh.id, value: previous.value }
  const updated = manualContext(file, 'A')
  assert.match(updated.notice!, /覆盖不全/)
  assert.equal(updated.ref, fresh.id)
  assert.deepEqual(updated.checks, retained.checks)
  assert.deepEqual(updated.args, previous.value.args)
})
