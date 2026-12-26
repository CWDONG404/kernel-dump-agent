import test from 'node:test'
import assert from 'node:assert/strict'
import { addSample, newCase } from '../src/main/v2/journal'
import type { Sample } from '../src/shared/v2/case'
import type { NativeLocation, NativeModule } from '../src/shared/v2/native'
import { framePosition, idDisplay, stackChoice, threadMatches } from '../src/shared/v2/stack'

const module: NativeModule = {
  id: 'm1',
  name: 'FrameTest.sys',
  loaded: true,
  base: '0xffff800000000000',
  end: '0xffff800000001000',
  size: 0x1000,
  timestamp: 1,
  checksum: 20,
  index: 1,
  symbolType: 'PDB',
  symbolState: 'matched',
  attempted: true
}
const frame: NativeLocation = {
  ip: '0xffff800000000210',
  moduleId: 'm1',
  symbol: 'FrameTest!Acquire',
  rva: '0x210',
  displacement: '0x10',
  mapping: 'unique'
}
const s = addSample(newCase('栈定位合成用例'), {
  path: '',
  name: 'synthetic',
  bytes: 0,
  stamp: '',
  modified: 0,
  sha256: ''
})
s.moduleCoverage = 'complete'
s.modules = [module]
s.moduleRefs = { m1: 'E003' }

test('保留最近符号的位移，区分仅导出、缺标识、缺页和映射冲突', () => {
  const matched = framePosition(s, frame)
  assert.equal(matched.label, 'FrameTest!Acquire + 0x10')
  assert.equal(matched.relative, 'FrameTest.sys + 0x210')
  assert.equal(matched.note, '最近符号')
  assert.equal(framePosition({ ...s, modules: [{ ...module, symbolState: 'exports' }] }, frame).note, '最近导出')
  assert.equal(
    framePosition({ ...s, modules: [{ ...module, symbolState: 'mismatch' }] }, frame).label,
    matched.relative
  )
  for (const f of [
    { ...frame, displacement: undefined },
    { ...frame, displacement: '0x220' },
    { ...frame, rva: '0xf' }
  ])
    assert.doesNotMatch(framePosition(s, f).label, /Acquire/)
  assert.equal(framePosition({ ...s, moduleCoverage: 'partial' }, frame).moduleId, undefined)
  assert.equal(framePosition({ ...s, modules: [module, { ...module, id: 'm2' }] }, frame).moduleId, undefined)
})
test('优先展示持锁线程的栈，保留手工选择，失效线程编号与空帧都提示缺口', () => {
  const stacks = ['current', 'g1:t0'].map((threadId, i) => ({
    ref: 'E00' + i,
    value: { threadId, frames: [frame] }
  }))
  const sample = {
    ...s,
    stacks,
    open: { ref: 'E003', value: { code: 0x9f, args: ['0x4', '0x10', '0xffff800000000150', '0x20'] } },
    power: { ref: 'E002', value: { threadId: 'g1:t0', subtype: 4, blockedThread: '0xffff800000000150', threadObject: 'verified' } }
  } as Sample
  const initial = stackChoice(sample, '')
  assert.equal(initial.selected?.ref, 'E001')
  assert.match(initial.labels('g1:t0'), /持锁线程/)
  assert.equal(initial.missing, undefined)
  assert.equal(stackChoice(sample, 'E000').selected?.ref, 'E000')
  sample.power!.value.threadObject = 'unavailable'
  assert.equal(stackChoice(sample, '').selected?.ref, 'E000')
  assert.equal(stackChoice(sample, '').labels('g1:t0'), 'g1:t0')
  sample.power!.value.threadObject = 'verified'
  sample.stacks[1]!.value.frames = []
  assert.equal(stackChoice(sample, 'E001').missing, 'PnP 持锁线程')
  sample.power!.value.threadId = 'g3:t0'
  assert.equal(stackChoice(sample, 'E001').labels('g1:t0'), 'g1:t0')
  assert.equal(stackChoice(sample, 'E001').missing, 'PnP 持锁线程')
})
test('已读线程可按十进制和十六进制匹配，拒绝把精确 PID 查询变成部分匹配', () => {
  const t = { id: 'g2:t0', address: '0xffff800000002000', pid: '0x0004', tid: '0x501', state: 5, current: false }
  for (const text of ['PID: 4', 'pid=0x004', 'tid:1281', '等待', 'ffff8000`00002000'])
    assert(threadMatches(t, text))
  assert(!threadMatches(t, 'pid:41'))
  assert(!threadMatches(t, 'tid:0x4'))
  assert(!threadMatches({ ...t, pid: undefined }, 'pid=0'))
  assert.equal(idDisplay('0xffffffffffffffff'), '18446744073709551615 (0xffffffffffffffff)')
  assert.equal(idDisplay(''), '—')
})
