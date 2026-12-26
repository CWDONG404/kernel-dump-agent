// 只复制基础版 4 个 DLL 与指定构建的 worker 到新目录，不读取任何现成转储、外部符号或网络。
import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { after, before, test } from 'node:test'
import { register } from 'tsx/esm/api'
import { faultAccessFixture, fixtureDump } from '../src/main/v2/lab-fixture.mjs'
import { inPageFixture } from './v2-inpage-fixture.mjs'

const unregister = register()
const { Engine } = await import('../src/main/v2/bridge.ts')
const { inPageCategory } = await import('../src/shared/v2/native.ts')
const root = resolve('.tmp')
const source = process.argv.includes('--isolated') ? join(root, 'v2-inpage-build', 'bin') : resolve('resources/native')
let work

before(async () => {
  await mkdir(root, { recursive: true })
  work = await mkdtemp(join(root, 'v2-inpage-test-'))
  for (const name of ['dump-engine.exe', 'dbgeng.dll', 'dbgcore.dll', 'dbghelp.dll', 'dbgmodel.dll'])
    await copyFile(join(source, name), join(work, name))
})
after(async () => {
  await unregister()
  if (!work) return
  assert.equal(dirname(resolve(work)), root)
  assert.ok(basename(work).startsWith('v2-inpage-test-'))
  await rm(work, { recursive: true, force: true, maxRetries: 4 })
})

const fault = { op: 'fault' }
const detail = { op: 'fault', detail: 'operation' }
let index = 0
async function query(input, ...commands) {
  const bytes = typeof input === 'string' ? inPageFixture(input) : input
  const dumpPath = join(work, '调入失败 ' + (++index) + '.dmp')
  await writeFile(dumpPath, bytes, { flag: 'wx' })
  const engine = new Engine({ exe: join(work, 'dump-engine.exe'), scratch: join(work, 'scratch') })
  const run = action => engine.run(action, AbortSignal.timeout(25_000))
  try {
    const opened = await run({ op: 'open', dumpPath, symbolPath: '' })
    assert.ok(opened.ok, opened.reason)
    const replies = []
    for (const action of commands.length ? commands : [fault, detail]) replies.push(await run(action))
    assert.ok((await run({ op: 'close' })).ok)
    assert.deepEqual(await readFile(dumpPath), bytes)
    return replies
  } finally {
    engine.stop()
  }
}

function denied(reply) {
  assert.equal(reply.ok, false)
  assert.equal(reply.complete, false)
  assert.ok(reply.reason)
  assert.deepEqual(reply.data, {})
}

test('同一指令与目标只改下层错误，初查完全相同，追加核验后能区分超时和设备报告错误', async () => {
  const [baseA, a] = await query('timeout')
  const [baseB, b] = await query('device')
  assert.deepEqual(baseA.data, baseB.data)
  for (const base of [baseA, baseB]) {
    assert.ok(base.ok && base.complete, base.reason)
    assert.equal(base.data.exceptionRecord, 'match')
    assert.equal(base.data.contextIP, 'match')
    assert.equal(base.data.inPageStatus, 'available')
    assert.equal(base.data.access, 'read')
    assert.equal(base.data.accessStatus, undefined)
    for (const key of ['ioCategory', 'ioStatus', 'targetPage', 'detailed']) assert.equal(base.data[key], undefined)
  }
  for (const [reply, status, category] of [[a, '0xc00000b5', 'timeout'], [b, '0xc0000185', 'device_error']]) {
    assert.ok(reply.ok && reply.complete, reply.reason)
    assert.equal(reply.data.ip, baseA.data.ip)
    assert.equal(reply.data.accessAddress, baseA.data.accessAddress)
    assert.equal(reply.data.moduleId, 'm1')
    assert.equal(reply.data.inPageStatus, 'verified')
    assert.equal(reply.data.detailed, true)
    assert.equal(reply.data.ioStatus, status)
    assert.equal(reply.data.ioCategory, category)
    assert.equal(reply.data.targetPage, 'captured')
    assert.equal(reply.data.targetMapping, 'missing')
    assert.equal(reply.data.targetClass, 'kernel')
  }
})

test('0x1000007E、不同操作与有限状态分类，未知的错误码保留数值', async () => {
  for (const [mode, expected, category, access = 'read'] of [
    ['alias', '0xc00000b5', 'timeout'], ['disconnected', '0xc000009d', 'device_missing'],
    ['absent', '0xc000000e', 'device_missing'], ['resources', '0xc000009a', 'resources'],
    ['other', '0xc0000001', 'other'], ['write', '0xc00000b5', 'timeout', 'write'],
    ['execute', '0xc00000b5', 'timeout', 'execute']
  ]) {
    const [base, reply] = await query(mode)
    assert.ok(base.ok && reply.ok, mode + ' ' + reply.reason)
    assert.equal(reply.data.access, access)
    assert.equal(reply.data.ioStatus, expected)
    assert.equal(reply.data.ioCategory, category)
    assert.equal(inPageCategory(expected), category)
  }
})

test('上下文缺失或目标缺页时保留独立核实的错误码，并明确覆盖不完整', async () => {
  for (const mode of ['missing-context', 'image']) {
    const [base, reply] = await query(mode)
    assert.ok(base.ok && reply.ok)
    assert.equal(reply.complete, false)
    assert.ok(reply.reason)
    assert.equal(reply.data.contextIP, mode === 'image' ? 'match' : 'missing')
    assert.equal(reply.data.targetPage, mode === 'image' ? 'unavailable' : 'captured')
    assert.equal(reply.data.targetModuleId, mode === 'image' ? 'm0' : undefined)
    assert.equal(reply.data.ioStatus, '0xc00000b5')
    assert.equal(reply.data.ioCategory, 'timeout')
  }
})

test('拒绝记录冲突、无效参数个数、记录缺页或操作未知，不能用头部副本补齐', async () => {
  for (const [mode, record, state] of [
    ['short', 'match', 'missing_parameters'], ['extra', 'missing'], ['invalid', 'match', 'unknown_operation'],
    ['wrong-ip', 'mismatch'], ['wrong-code', 'mismatch'], ['wrong-arg', 'mismatch'], ['conflict', 'match', 'available'],
    ['missing-record', 'missing']
  ]) {
    const [base, reply] = await query(mode)
    assert.ok(base.ok && !base.complete && base.reason, mode)
    assert.equal(base.data.exceptionRecord, record, mode)
    assert.equal(base.data.inPageStatus, state, mode)
    assert.equal(base.data.ioStatus, undefined)
    if (mode === 'conflict') assert.equal(base.data.contextIP, 'mismatch')
    denied(reply)
  }
  // 已保存前两个槽不等于第三个槽可读。初查不跨过 [1]，追加时必须读足完整记录。
  const [prefix, truncated] = await query('truncated')
  assert.ok(prefix.ok)
  assert.equal(prefix.data.inPageStatus, 'available')
  assert.equal(prefix.data.ioStatus, undefined)
  denied(truncated)
  assert.match(truncated.reason, /记录不完整/)
})

test('脏高位、成功或警告不能当作下层错误，目标字节独立记录', async () => {
  for (const mode of ['noncanonical', 'success', 'warning']) {
    const [base, reply] = await query(mode)
    assert.equal(base.data.inPageStatus, 'available')
    assert.ok(reply.ok && !reply.complete && reply.reason)
    assert.equal(reply.data.inPageStatus, 'invalid_status')
    assert.equal(reply.data.ioStatus, undefined)
    assert.equal(reply.data.ioCategory, undefined)
    assert.equal(reply.data.targetPage, 'captured')
  }
  for (const status of ['0x00000000', '0x80000001', '0xffffffffc0000185', '0xc000000', 'not-a-status'])
    assert.equal(inPageCategory(status), undefined)
})

test('旧访问违规仍走原核验路径，其他异常与自选地址均拒绝追加', async () => {
  const [base, av] = await query(faultAccessFixture())
  assert.equal(base.data.accessStatus, 'verified')
  assert.equal(av.data.targetPage, 'captured')
  assert.equal(av.data.ioStatus, undefined)
  assert.equal(av.data.inPageStatus, undefined)
  for (const data of [fixtureDump({ code: 0x3b }), fixtureDump()]) denied((await query(data, detail))[0])
  const [pointer, stray, valid, again] = await query('timeout', { ...detail, address: '0x10000' },
    { ...detail, ioStatus: '0xc0000185' }, detail, fault)
  denied(pointer)
  denied(stray)
  assert.equal(valid.data.ioCategory, 'timeout')
  assert.equal(again.data.inPageStatus, 'available')
  assert.equal(again.data.ioStatus, undefined)
})

for (const [label, generate] of [
  ['一般异常', () => fixtureDump()], ['一般异常 M', () => fixtureDump({ code: 0x1000007e })],
  ['访问违规', () => faultAccessFixture()], ['访问违规 M', () => faultAccessFixture('alias')],
  ['页面调入', () => inPageFixture()], ['页面调入 M', () => inPageFixture('alias')]
]) {
  test('0x7E 已保存零 RIP 与非零停止地址冲突 · ' + label, async () => {
    const input = generate()
    assert.notEqual(input.readBigUInt64LE(0x48), 0n)
    input.writeBigUInt64LE(0n, 0x172f8)
    const [base, target, saved, current] = await query(input, fault, detail,
      { op: 'stack', threadId: 'exception' }, { op: 'stack' })
    assert.ok(base.ok && !base.complete && base.reason)
    assert.equal(base.data.exceptionRecord, 'match')
    assert.equal(base.data.contextIP, 'mismatch')
    assert.equal(BigInt(base.data.savedIP), 0n)
    assert.equal(base.data.nullExecution, undefined)
    denied(target)
    denied(saved)
    assert.equal(current.data.frames[0].moduleId, 'm1')
  })
}

test('0x7E 访问违规有非零 RIP 冲突也拒绝核对目标，控制标志无效则保持缺失', async () => {
  const [conflict, rejected] = await query(faultAccessFixture('conflict'))
  assert.equal(conflict.data.contextIP, 'mismatch')
  denied(rejected)
  const absent = faultAccessFixture()
  absent.writeUInt32LE(0, 0x17230)
  absent.writeBigUInt64LE(0n, 0x172f8)
  const [base, target] = await query(absent)
  for (const reply of [base, target]) {
    assert.ok(reply.ok && !reply.complete)
    assert.equal(reply.data.contextIP, 'missing')
    assert.equal(reply.data.savedIP, undefined)
  }
  assert.equal(target.data.targetPage, 'captured')
})

test('零地址执行仍需参数、异常记录和保存控制上下文共同印证，不能借用当前线程栈', async () => {
  const { executeZeroFixture } = await import('./v2-native-fixture.mjs')
  for (const mode of ['zero', 'alias']) {
    const [base, target, saved, current] = await query(executeZeroFixture(mode), fault, detail,
      { op: 'stack', threadId: 'exception' }, { op: 'stack' })
    for (const reply of [base, target]) {
      assert.ok(reply.ok && !reply.complete)
      assert.equal(reply.data.contextIP, 'match')
      assert.equal(reply.data.nullExecution, true)
      assert.equal(reply.data.access, 'execute')
      assert.equal(BigInt(reply.data.savedIP), 0n)
      assert.equal(BigInt(reply.data.accessAddress), 0n)
    }
    assert.equal(target.data.targetPage, 'not_checked')
    denied(saved)
    assert.equal(current.data.frames[0].moduleId, 'm1')
  }
  for (const mode of ['write', 'address', 'target', 'short', 'rip', 'flags', 'rsp', 'record', 'status']) {
    const [base, target] = await query(executeZeroFixture(mode))
    denied(base)
    denied(target)
  }
})
