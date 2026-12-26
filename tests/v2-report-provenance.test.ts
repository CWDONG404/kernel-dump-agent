import assert from 'node:assert/strict'
import test from 'node:test'
import { addSample, Journal, newCase } from '../src/main/v2/journal'
import { revise } from '../src/main/v2/judgment'
import { exerciseOpen } from '../src/main/v2/replay'
import { buildReport, bugSummary } from '../src/main/v2/reports'
import { project } from '../src/main/v2/reports/projection'
import type { CaseFile, Coverage, EvidenceSource, Sample } from '../src/shared/v2/case'
import type { NativeFrame, NativeModule } from '../src/shared/v2/native'

const privateText = 'INTERNAL_UNPUBLISHED'
const outputs = (file: CaseFile) => [buildReport(file), bugSummary(file)]
const image: NativeModule = {
  id: 'm1', index: 1, name: 'ExampleIO.sys', loaded: true, base: '0xffff800000100000', end: '0xffff800000110000',
  size: 0x10000, timestamp: 7777, checksum: 231, symbolState: 'deferred', symbolType: '', attempted: false
}
const frame: NativeFrame = {
  ip: '0xffff800000103420', rva: '0x3420', index: 0, stack: '0xffff800000202000', returnAddress: '0x0',
  moduleId: 'm1', mapping: 'unique', symbol: privateText, displacement: '0x9357'
}

function pair() {
  const file = newCase(privateText)
  file.id = '12345678-abcd-4aaa-a123-123456789999'
  const journal = new Journal(file)
  function record(s: Sample, op: string, coverage: Coverage = 'complete', source: EvidenceSource = 'dbgeng') {
    return journal.add(s.id, { op, source, coverage, title: privateText, detail: privateText }, {}).id
  }
  function add() {
    const s = addSample(file, { path: privateText, name: privateText, bytes: 1024, modified: 0, stamp: '', sha256: '' })
    s.status = 'partial'
    s.open = { ref: record(s, 'open'), value: { ...exerciseOpen(s.id), code: 0x7e,
      args: ['0xc0000005', frame.ip, '0x550000', '0x560000'] } }
    s.fault = { ref: record(s, 'faultDetails', 'partial'), value: {
      ip: frame.ip, moduleId: 'm1', mapping: 'unique', rva: frame.rva,
      exceptionRecord: 'match', contextIP: 'match', access: 'write', detailed: true,
      exceptionCode: '0xc0000005', exceptionAddress: frame.ip,
      ...s.id === 'A'
        ? { accessAddress: '0xffff800000200123', targetClass: 'kernel', targetMapping: 'unique', targetModuleId: 'm0', targetPage: 'unavailable' }
        : { accessAddress: '0x0', targetClass: 'zero', targetMapping: 'missing', targetPage: 'not_checked' }
    } }
    s.modules = [{ ...image, name: 'ntoskrnl.exe', id: 'm0', index: 0, base: '0xffff800000200000', end: '0xffff800000210000' }, { ...image }]
    s.moduleCoverage = 'complete'
    s.moduleRefs = { m0: record(s, 'modules'), m1: record(s, 'modules') }
    return s
  }
  const a = add(), b = add()
  const reviseFile = () => revise(file, privateText)
  reviseFile()
  return { file, a, b, record, reviseFile }
}

test('未达到帧数上限的部分栈仍须说明限制，不能由失败和历史记录污染已恢复的栈', () => {
  const { file, a, record } = pair()
  const failed = record(a, 'exception', 'failed')
  for (const text of outputs(file)) {
    assert.match(text, /异常上下文栈未取得/)
    assert.ok(text.includes(failed))
  }
  const ref = record(a, 'exception', 'partial')
  a.stacks.push({ ref, value: { threadId: 'exception', contextRestored: true, truncated: false, frames: [] } })
  const frames = a.stacks[0]!.value.frames
  for (const text of outputs(file)) assert.match(text, /未取得可核验的栈帧/)
  frames.push({ ...frame })
  for (const text of outputs(file)) assert.match(text, /仅取得栈顶/)
  frames.push({ ...frame, index: 1, returnAddress: '0x103520' })
  for (const text of outputs(file)) {
    assert.match(text, /末帧仍有未展开的返回地址/)
    assert.ok(text.includes(ref))
    assert.doesNotMatch(text, /0x103520|0x9357|INTERNAL_UNPUBLISHED/)
  }
  frames[1]!.returnAddress = '0x0'
  for (const text of outputs(file)) assert.match(text, /栈.*未完整核实/)
  a.stacks[0]!.ref = record(a, 'exception')
  for (const text of outputs(file)) assert.doesNotMatch(text, /栈.*未完整核实|末帧仍有未展开|异常上下文栈未取得/)
  a.stacks[0]!.value.truncated = true
  for (const text of outputs(file)) assert.match(text, /栈.*截断/)
})

test('0x7E 跨案交接保留相同 RVA 与目标类别反例，仅引用已核实的模块、现场和追加记录', () => {
  const { file, a, b } = pair()
  const row = project(file).pairs[0]!
  assert.match(row.observation, /故障 RVA 一致/)
  assert.match(row.observation, /访问目标.*类别不同/)
  for (const ref of [a.fault!.ref, b.fault!.ref, a.moduleRefs.m0!, a.moduleRefs.m1!, b.moduleRefs.m1!]) {
    assert.ok(row.observationRefs.ids.includes(ref))
    assert.ok(row.refs.ids.includes(ref))
  }
  for (const text of outputs(file)) {
    assert.match(text, /分别核对.*来源.*传入路径/)
    assert.doesNotMatch(text, /ExampleIO|ntoskrnl|0xffff|0x3420|INTERNAL_UNPUBLISHED/)
  }
  assert.match(buildReport(file, { names: true }), /ExampleIO\.sys/)
  assert.doesNotMatch(buildReport(file, { names: true, versions: true }), /0x3420|0xffff/)
  b.fault!.value.contextIP = 'mismatch'
  assert.doesNotMatch(project(file).pairs[0]!.observation, /故障 RVA 一致/)
  b.fault!.value.contextIP = 'match'
  b.fault!.value.rva = '0x1111'
  assert.doesNotMatch(project(file).pairs[0]!.observation, /故障 RVA 一致/)
  b.fault!.value.rva = privateText
  for (const text of outputs(file)) assert.doesNotMatch(text, /INTERNAL_UNPUBLISHED|故障 RVA 一致/)
})

test('0x9F/4 只比较已绑定的持锁线程状态和等待原因，线程页证据可追溯', () => {
  const { file, a, b, record, reviseFile } = pair()
  for (const s of [a, b]) {
    delete s.fault
    const pointer = s === a ? '0x567890' : '0x723456'
    s.open!.value.code = 0x9f
    s.open!.value.args = ['0x4', '0x258', pointer, '0x632100']
    s.power = { ref: record(s, 'power'), value: { subtype: 4, blockedThread: pointer, threadId: 't1',
      layers: [], devices: [], triageVerified: true } }
    s.threads = { ref: record(s, 'threads'), value: { scope: 'process_list', offset: 0, total: 1, nextOffset: null,
      threads: [{ id: 't1', address: pointer, current: false, state: s === a ? 5 : 2, waitReason: 7 }] } }
  }
  reviseFile()
  const p = project(file).pairs[0]!
  assert.match(p.observation, /持锁线程.*调度状态不同/)
  assert.ok(p.observationRefs.ids.includes(a.threads!.ref))
  assert.ok(p.observationRefs.ids.includes(b.threads!.ref))
  b.threads!.value.threads[0]!.state = 5
  b.threads!.value.threads[0]!.waitReason = 9
  reviseFile()
  for (const text of outputs(file)) {
    assert.match(text, /等待原因码不同/)
    assert.match(text, /等待对象.*等待链/)
    assert.doesNotMatch(text, /0x567890|0x723456|INTERNAL_UNPUBLISHED/)
  }
  b.power!.value.blockedThread = '0x654321'
  assert.doesNotMatch(project(file).pairs[0]!.observation, /等待原因码不同/)
})

test('换代、跨样本或未采用的模块记录不能支持导出名称、构建版本和位置对齐', () => {
  const { file, a, b, record, reviseFile } = pair()
  const m = a.modules[1]!
  m.name = 'PrivateOnly.sys'
  m.version = '5.6.7.8'
  reviseFile()
  const opts = { names: true, versions: true }
  assert.match(buildReport(file, opts), /PrivateOnly\.sys/)
  a.moduleRefs.m1 = b.moduleRefs.m1!
  for (const text of [buildReport(file, opts), bugSummary(file, opts)])
    assert.doesNotMatch(text, /PrivateOnly\.sys|5\.6\.7\.8/)
  m.name = image.name
  a.moduleRefs.m1 = record(a, 'symbol-attempt-module')
  assert.doesNotMatch(project(file).pairs[0]!.observation, /故障 RVA 一致/)
  a.moduleRefs.m1 = record(a, 'module')
  assert.match(project(file).pairs[0]!.observation, /故障 RVA 一致/)
  a.epoch++
  assert.doesNotMatch(project(file).pairs[0]!.observation, /故障 RVA 一致/)
})

test('单份详细访问记录不足以对比，两份详细结果连接至新增证据；不同子型单独说明', () => {
  const { file, a, b } = pair()
  b.fault!.value.detailed = false
  const p = project(file).pairs[0]!
  assert.match(p.text, /补查两份访问目标/)
  assert.doesNotMatch(p.text, /地址类别不同/)
  a.open!.value.code = b.open!.value.code = 0x9f
  a.open!.value.args[0] = '0x3'
  b.open!.value.args[0] = '0x4'
  delete a.fault
  delete b.fault
  revise(file, privateText)
  for (const text of outputs(file)) assert.match(text, /参数子型不同/)
})

test('HTML 和复制摘要共用随机交接号，指纹取消和符号视图回退均指向证据，绝不输出摘要值或底层原因', () => {
  const { file, a, b, record } = pair()
  const cancelled = record(a, 'hash', 'cancelled', 'file')
  a.symbolSnapshot = { ref: record(a, 'symbol-rollback', 'failed', 'symbols'), reason: privateText }
  b.file.sha256 = 'df'.repeat(32)
  b.actions.hash = record(b, 'hash', 'complete', 'file')
  const rollback = record(b, 'symbol-rollback', 'failed', 'symbols')
  record(b, 'symbol-attempt-stack')
  for (const text of outputs(file)) {
    assert.match(text, /交接号.*KDA-12345678ABCD/)
    assert.match(text, /指纹核验已取消/)
    assert.match(text, /符号.*授权已撤回/)
    assert.match(text, /上次.*符号视图/)
    for (const ref of [cancelled, a.symbolSnapshot.ref, b.actions.hash, rollback]) assert.ok(text.includes(ref))
    assert.ok(!text.includes(file.id) && !text.includes(b.file.sha256))
    assert.ok(!text.includes(privateText))
  }
  assert.match(buildReport(file), /未采用.*线程栈/)
  file.id = privateText
  a.file.sha256 = 'fa'.repeat(32)
  a.actions.hash = record(a, 'hash', 'complete', 'file')
  delete a.symbolSnapshot
  a.epoch++
  b.epoch++
  // 历史索引仍保留“保留上次符号视图”事件，当前警告则应随新一代成功读取清除。
  for (const text of outputs(file)) assert.doesNotMatch(text, /KDA-|INTERNAL_UNPUBLISHED|仍采用上次|授权已撤回|指纹核验已取消/)
})
