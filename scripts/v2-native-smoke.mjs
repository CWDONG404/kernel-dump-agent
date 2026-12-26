// 该测试从不联网、不读取用户转储。--public-cache 仅使用已经准备好的微软公开符号缓存。
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { after, test } from 'node:test'
import { register } from 'tsx/esm/api'

import { fixtureDump, windowsFixture } from './fixture-dump.mjs'
import { buildExample, dumpWithImage, environment, executeZeroFixture, faultAccessFixture, powerFixture } from './v2-native-fixture.mjs'

const publicTests = process.argv.includes('--public-cache')
const noDia = process.argv.includes('--no-dia')
const archive = process.argv.includes('--archive')
const executable = archive
  ? resolve(process.env.KDA_PACKAGE_PATH || 'release/win-unpacked', 'resources/native/dump-engine.exe')
  : resolve('resources/native/dump-engine.exe')
const root = resolve('.tmp')
mkdirSync(root, { recursive: true })
const workspace = mkdtempSync(join(root, 'kda-v2-native-'))
const dir = join(workspace, '合成样本')
mkdirSync(dir)
const dumpPath = join(dir, '蓝屏样本 01.dmp')
const options = { cwd: dirname(executable), windowsHide: true,
  env: { ...environment(), APPDATA: workspace, LOCALAPPDATA: workspace, USERPROFILE: workspace, TMP: workspace, TEMP: workspace },
  timeout: 35_000 }
after(() => {
  assert.equal(dirname(resolve(workspace)), root)
  assert.ok(basename(workspace).startsWith('kda-v2-native-'))
  rmSync(workspace, { recursive: true, force: true, maxRetries: 3 })
})

const open = { op: 'open', dumpPath, symbolPath: '' }
const close = { op: 'close' }
const fault = { op: 'fault' }
const modules = { op: 'modules' }
const threads = { op: 'threads' }
const stack = { op: 'stack' }
const exception = { op: 'stack', threadId: 'exception' }
const power = { op: 'power' }
const operation = { op: 'power', detail: 'operation' }
const target = { op: 'fault', detail: 'operation' }
const kernel = { op: 'reload', moduleId: 'm0' }
const driver = { op: 'reload', moduleId: 'm1' }

test('固定卷预检只读取属性，不接受目录联接、设备、路径穿越和类型错配', () => {
  const data = fixtureDump()
  writeFileSync(dumpPath, data)
  const junction = join(workspace, '仅指向本次合成目录的联接')
  symlinkSync(dir, junction, 'junction')
  const absent = join(dir, '尚未创建', 'report.html')
  const paths = [
    [dir, 'directory', 1], [dumpPath, 'file', 1], [dumpPath, 'directory', 0], [dir, 'file', 0],
    [absent, 'file', 0], [absent, 'file-or-new', 1], [dirname(absent), 'directory-or-new', 1],
    [join(dumpPath, 'foo'), 'directory-or-new', 0], [junction, 'directory', 0],
    [join(junction, basename(dumpPath)), 'file', 0], [join(junction, 'new.html'), 'file-or-new', 0],
    [dir + '\\..\\new.html', 'file-or-new', 0], [join(dir, 'AUX.exe'), 'file-or-new', 0],
    [dumpPath + ':alternate', 'file', 0], [dumpPath, 'arbitrary', 0], [dumpPath, 'file', 1]
  ]
  const check = spawnSync(executable, ['--verify-local'], { ...options, encoding: 'utf8',
    input: paths.map(([path,kind]) => JSON.stringify({path,kind}) + '\n').join('') })
  if (check.error) throw check.error
  assert.equal(check.status, 0, check.stderr)
  assert.deepEqual(check.stdout.trim().split(/\r?\n/), paths.map(([, , expected]) => String(expected)))
  assert.equal(existsSync(dirname(absent)), false)
  assert.deepEqual(readFileSync(dumpPath), data)
})
function lookup(moduleId, kind, name, field) {
  return { op: 'lookup', moduleId, kind, name, field }
}

function wire(request, i) {
  return (typeof request === 'string' ? request : JSON.stringify({ id: String(i), ...request })) + '\n'
}

function session(data, ...requests) {
  writeFileSync(dumpPath, data)
  const child = spawnSync(executable, ['--v2'], { ...options, input: requests.map(wire).join(''),
    maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' })
  if (child.error) throw child.error
  assert.equal(child.status, 0, child.stderr)
  assert.ok(readFileSync(dumpPath).equals(data), '引擎不能写入转储')
  const frames = child.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line))
  assert.equal(frames.length, requests.length, JSON.stringify(frames.at(-1)).slice(0, 450))
  for (const [i, frame] of frames.entries()) {
    const request = requests[i]
    if (typeof request !== 'string') {
      assert.equal(frame.id, String(i))
      assert.equal(frame.op, request.op)
    }
    assert.equal(typeof frame.output, 'string')
    assert.equal(typeof frame.ok, 'boolean')
    assert.equal(typeof frame.complete, 'boolean')
    assert.ok(Number.isSafeInteger(frame.elapsedMs))
    if (!frame.complete) assert.ok(frame.reason)
    if (!frame.ok) {
      assert.equal(frame.complete, false)
      assert.deepEqual(frame.data, {})
    }
  }
  return frames
}

function success(frame) {
  assert.equal(frame.ok, true, frame.reason)
  return frame.data
}

function denied(frame) {
  assert.equal(frame.ok, false, '该操作应当被拒绝 ' + frame.op)
  assert.equal(frame.complete, false)
}

test('0x7E 追加访问目标核验，区分缺页、已保存字节、非映像地址和零地址', () => {
  for (const [mode, category, mapping, page] of [
    ['captured', 'kernel', 'missing', 'captured'], ['alias', 'kernel', 'missing', 'captured'],
    ['image', 'kernel', 'unique', 'unavailable'], ['null', 'zero', 'missing', 'not_checked'],
    ['low', 'low', 'missing', 'not_checked']
  ]) {
    const [, base, detail] = session(faultAccessFixture(mode), open, fault, target, close)
    assert.equal(success(base).access, 'write')
    assert.equal(base.data.targetClass, undefined)
    const f = success(detail)
    assert.equal(f.detailed, true)
    assert.equal(f.ip, base.data.ip)
    assert.equal(f.accessAddress, base.data.accessAddress)
    assert.equal(f.moduleId, 'm1')
    assert.equal(f.targetClass, category)
    assert.equal(f.targetMapping, mapping)
    assert.equal(f.targetModuleId, mapping === 'unique' ? 'm0' : undefined)
    assert.equal(f.targetPage, page)
    assert.equal(detail.complete, page !== 'unavailable')
  }
  for (const data of [fixtureDump(), fixtureDump({code:0x3b}), faultAccessFixture('short'), faultAccessFixture('invalid')])
    denied(session(data, open, target, close)[1])
  const [, wrong, pointer, third, valid] = session(faultAccessFixture(), open, { ...target, detail:'memory' },
    { ...target, address: '0x0' }, { ...target, moduleId:'m0' }, target, close)
  for (const result of [wrong, pointer, third]) denied(result)
  success(valid)
})

test('0x7E 异常位置匹配时仍要标记 AV 参数缺失或操作码异常', () => {
  for (const [mode, expected] of [['short', 'missing_parameters'], ['invalid', 'unknown_operation']]) {
    const [, base, detail] = session(faultAccessFixture(mode), open, fault, target, close)
    const f = success(base)
    assert.equal(f.moduleId, 'm1')
    assert.equal(f.exceptionRecord, 'match')
    assert.equal(f.contextIP, 'match')
    assert.equal(base.complete, false, JSON.stringify(f))
    assert.equal(f.accessStatus, expected)
    assert.equal(f.access, undefined)
    assert.equal(f.accessAddress, undefined)
    denied(detail)
  }
})

test('0x7E 零地址执行必须有控制上下文和异常记录双重印证，不能借用当前线程', () => {
  for (const mode of ['zero', 'alias']) {
    const [, base, detail, saved, current] = session(executeZeroFixture(mode), open, fault, target, exception, stack, close)
    for (const item of [base, detail]) {
      const f = success(item)
      assert.equal(item.complete, false)
      assert.equal(f.nullExecution, true)
      assert.equal(f.accessStatus, 'verified')
      assert.equal(f.access, 'execute')
      assert.deepEqual([f.ip, f.accessAddress, f.exceptionAddress, f.savedIP].map(BigInt), Array(4).fill(0n))
      assert.equal(f.mapping, 'missing')
      assert.equal(f.moduleId, undefined)
    }
    assert.equal(detail.data.targetClass, 'zero')
    assert.equal(detail.data.targetPage, 'not_checked')
    denied(saved)
    assert.equal(success(current).frames[0].moduleId, 'm1')
  }
  for (const mode of ['write', 'address', 'target', 'short', 'rip', 'flags', 'rsp', 'record', 'status']) {
    const [, base, detail] = session(executeZeroFixture(mode), open, fault, target, close)
    denied(base)
    denied(detail)
  }
})

test('单进程持续调查和模块分页，保留 64 位值以及冲突证据', () => {
  const [start, first, second, single, event, saved, end] = session(fixtureDump(),
    open, { ...modules, limit: '1' }, { ...modules, offset: '1' }, { ...modules, moduleId: 'm1' }, fault, exception, close)
  assert.equal(success(start).code, 0x7e)
  assert.equal(start.data.args[0], '0xffffffffc0000096')
  assert.equal(success(first).nextOffset, 1)
  assert.equal(first.data.modules[0].name, 'ntoskrnl.exe')
  assert.equal(success(second).nextOffset, null)
  assert.equal(second.data.modules[0].name, 'ExampleIO.sys')
  assert.deepEqual(success(single).modules[0], second.data.modules[0])
  assert.equal(single.data.total, 1)
  assert.equal(single.data.modules[0].symbolState, 'deferred')
  assert.equal(success(event).moduleId, 'm1')
  assert.equal(event.data.mapping, 'unique')
  assert.equal(event.data.exceptionRecord, 'match')
  assert.equal(event.data.contextIP, 'match')
  assert.equal(success(saved).frames[0].ip, event.data.ip)
  assert.equal(saved.data.contextRestored, true)
  assert.equal(success(end).closed, true)

  const [, conflict, savedConflict] = session(fixtureDump({ conflict: true }), open, fault, exception, close)
  assert.equal(success(conflict).contextIP, 'mismatch')
  assert.equal(conflict.complete, false)
  assert.equal(success(savedConflict).frames[0].ip, conflict.data.savedIP)
  assert.equal(savedConflict.complete, false)
  const [, absent, invalid] = session(fixtureDump({ withoutContext: true }), open, fault, exception, close)
  assert.equal(success(absent).exceptionRecord, 'missing')
  assert.equal(absent.data.contextIP, 'missing')
  denied(invalid)
  const [, unowned] = session(fixtureDump({ noOwner: true }), open, fault, close)
  assert.equal(success(unowned).mapping, 'missing')
  assert.equal(unowned.data.module, undefined)
  assert.equal(unowned.complete, false)
  const [, bytes] = session(fixtureDump({ withPage: true }), open, fault, close)
  assert.equal(success(bytes).mnemonic.toLowerCase(), 'int')
  const [, systemService, serviceStack] = session(fixtureDump({ code: 0x3b }), open, fault, exception, close)
  assert.equal(success(systemService).contextIP, 'match')
  assert.equal(systemService.data.exceptionRecord, undefined)
  assert.equal(success(serviceStack).frames[0].ip, systemService.data.ip)
  assert.equal(serviceStack.complete, false)
  assert.match(serviceStack.reason, /仅取得栈顶/)
})

// 故障模块刻意在 256 条分页边界后，名称池与模块表完全分开。
function manyModules() {
  const data = fixtureDump()
  const count = 301, names = 0x25000, stride = 48
  data.fill(0, 0x19000, names + stride * count)
  data.writeUInt32LE(count, 0x2034)
  data.writeUInt32LE(names, 0x2038)
  data.writeUInt32LE(stride * count, 0x203c)
  for (let i = 0; i < count; ++i) {
    const row = 0x19000 + i * 0x90, pool = names + i * stride
    const name = i === 0 ? 'ntoskrnl.exe' : i === count - 1 ? 'ExampleIO.sys' : 'Driver' + i + '.sys'
    const base = i === 0 ? 0xfffff80110000000n : i === count - 1 ? 0xfffff80220400000n : 0xfffff80120000000n + BigInt(i) * 0x20000n
    data.writeUInt32LE(pool, row)
    data.writeBigUInt64LE(base, row + 0x38)
    data.writeBigUInt64LE(base + 0x1000n, row + 0x40)
    data.writeUInt32LE(i === 0 ? 0x2000000 : 0x20000, row + 0x48)
    data.writeUInt32LE(0x62400001, row + 0x88)
    data.writeUInt32LE(name.length, pool)
    data.write(name, pool + 4, 'utf16le')
  }
  return data
}

test('301 个模块分两页，保留尾页中的直接故障模块', () => {
  const [start, first, tail, event] = session(manyModules(), open, modules,
    { ...modules, offset: '256' }, fault, close)
  assert.equal(success(start).loaded, 301)
  assert.equal(success(first).total, 301)
  assert.equal(first.data.nextOffset, 256)
  assert.equal(success(tail).nextOffset, null)
  assert.equal(tail.data.total, 301)
  assert.deepEqual(first.data.missing, [])
  assert.deepEqual(tail.data.missing, [])
  const rows = [...first.data.modules, ...tail.data.modules]
  assert.deepEqual(rows.map(m => m.id), Array.from({length: 301}, (_, i) => 'm' + i))
  assert.equal(rows.at(-1).name, 'ExampleIO.sys')
  assert.equal(success(event).moduleId, 'm300')
})

test('缺少内核 PDB 时只核验 9F 参数的起始字节，不据此解析对象或提名驱动', () => {
  for (const mode of ['power', 'pnp']) {
    const fixture = powerFixture(mode)
    const [, base, deniedOperation, deniedAddress] = session(fixture, open, power, operation, { ...power, address: '0x0' }, close)
    assert.deepEqual(success(base).parameterPages, mode === 'power'
      ? { pdo: 'captured', irp: 'captured', triage: 'captured' }
      : { blockedThread: 'captured', triage: 'captured' })
    assert.equal(base.complete, false)
    assert.match(base.reason, /起始字节/)
    assert.equal(base.data.triageVerified, undefined)
    assert.equal(base.data.threadState, undefined)
    assert.equal(base.data.threadObject, 'not_checked')
    assert.equal(base.data.threadId, undefined)
    if (mode === 'power') assert.equal(base.data.pdoCheck, 'unknown')
    assert.deepEqual(base.data.layers, [])
    assert.deepEqual(base.data.devices, [])
    denied(deniedOperation)
    denied(deniedAddress)
    fixture.writeBigUInt64LE(0xffff840000a00000n, 0x58)
    fixture.writeBigUInt64LE(0x0n, 0x50)
    const [, gap] = session(fixture, open, power, close)
    assert.deepEqual(success(gap).parameterPages, mode === 'power'
      ? { pdo: 'captured', irp: 'unavailable', triage: 'not_checked' }
      : { blockedThread: 'not_checked', triage: 'unavailable' })
  }
})

test('调用栈超限可见，增加预算可取得新帧，缺少线程页时明确说明', () => {
  const dump = fixtureDump()
  dump.writeBigUInt64LE(0xfffff80220402500n, 0x17000)
  dump.writeBigUInt64LE(0xfffff80110011000n, 0x17008)
  const [, short, all, saved, empty] = session(dump, open, { ...stack, limit: '1' }, stack, exception, threads, close)
  assert.equal(success(short).frames.length, 1)
  assert.equal(short.data.truncated, true)
  assert.equal(short.complete, false)
  assert.equal(success(all).truncated, false)
  assert.equal(all.data.frames[2].moduleId, 'm0')
  assert.deepEqual(success(saved).frames, all.data.frames)
  assert.equal(success(empty).scope, 'unavailable')
  assert.equal(empty.complete, false)
  const [, badIp] = session(fixtureDump({ code: 0x133 }), open, fault, close)
  denied(badIp)
})

test('协议拒绝未知命令、缺失权限、重复字段、原始地址与未授权路径，失败后仍能正常调查', () => {
  const data = fixtureDump({ code: 0x9f })
  const bad = [open, { op: 'execute', command: 'anything' }, { ...modules, limit: '1025' },
    { ...threads, limit: '513' }, { ...stack, limit: '257' }, { ...stack, threadId: '0xffff840000002100' },
    { ...modules, moduleId: 'm9' }, { ...driver, moduleId: 'm1 extra' }, { ...driver, symbolPath: 'srv*cache' },
    { ...driver, symbolPath: '\\\\invalid.example\\share' }, { ...driver, symbolPath: dir + ';' },
    { ...driver, symbolPath: resolve(dir, 'nonexistent') }, { ...fault, stray: 'anything' }, lookup('m0', 'type', '_IRP*'),
    '{"id":"dup","op":"modules","op":"power"}', '{"id":"n","op":"modules","limit":1}',
    '{"id":"null","op":"modules","moduleId":"m0\\u0000"}', '{"id":"x","op":"modules","extra":{}}']
  const response = session(data, modules, open, ...bad, power, close)
  denied(response[0])
  success(response[1])
  response.slice(2, -2).forEach(denied)
  const opacity = response.at(-2)
  assert.equal(success(opacity).subtype, 3)
  assert.equal(opacity.complete, false)
  assert.deepEqual(opacity.data.layers, [])
  assert.deepEqual(opacity.data.devices, [])
  denied(session(data, { op: 'open', dumpPath })[0])
  denied(session(data, { ...open, symbolPath: 'https://invalid.example/' })[0])
  denied(session(Buffer.from('unsupported'), open)[0])
  const arm = fixtureDump()
  arm.writeUInt32LE(0xaa64, 0x30)
  denied(session(arm, open)[0])
})

test('结束、硬取消和重新打开不复用旧句柄', async () => {
  const data = fixtureDump()
  writeFileSync(dumpPath, data)
  const child = spawn(executable, ['--v2'], options)
  const lines = createInterface({ input: child.stdout })
  const closed = once(child, 'close')
  try {
    const reply = once(lines, 'line')
    child.stdin.write(wire(open, 0))
    const [line] = await reply
    success(JSON.parse(line))
    assert.throws(() => openSync(dumpPath, 'r+'), /EBUSY|EPERM|EACCES/)
  } finally {
    child.kill()
    await closed
    lines.close()
  }
  assert.equal(success(session(data, open, fault, close)[1]).moduleId, 'm1')
  assert.equal(success(session(data, open, fault)[1]).moduleId, 'm1') // EOF
})

test('原件没有 CodeView 且未提供同构建映像，重载也不得报为已知目标查找未命中', () => {
  const [, page, requested] = session(fixtureDump(), open, { ...modules, moduleId: 'm1' }, driver, close)
  const initial = success(page).modules[0]
  assert.equal(initial.attempted, false)
  const m = success(requested).module
  assert.equal(m.attempted, true)
  assert.equal(m.pdbGuid, undefined)
  assert.equal(m.symbolState, 'no_identity')
  assert.match(m.reason, /CodeView/)
})

test('自有 PE/PDB 的未命中、错误身份、符号重载、导出、类型及字段', () => {
  const sample = buildExample(workspace)
  const wrong = buildExample(workspace, 2)
  const absent = join(workspace, 'pe-only')
  const mismatch = join(workspace, 'mismatch')
  for (const folder of [absent, mismatch]) {
    mkdirSync(folder)
    writeFileSync(join(folder, 'ExampleIO.sys'), sample.pe)
  }
  writeFileSync(join(mismatch, 'ExampleIO.pdb'), wrong.pdb)
  const exported = lookup('m1', 'export', 'KdaTestExport')
  const symbol = lookup('m1', 'symbol', 'KdaTestExport')
  const type = lookup('m1', 'type', 'KdaTestInfo')
  const field = lookup('m1', 'field', 'KdaTestInfo', 'Payload')
  const [, before, missing, fromPe, invalid, rejected, actual, label, info, payload, afterReload, revoked, stale] =
    session(sample.dump, open, { ...modules, moduleId: 'm1' }, { ...driver, symbolPath: absent },
      exported, { ...driver, symbolPath: mismatch }, field,
      { ...driver, symbolPath: sample.dir + ';' + absent + ';' + sample.dir }, symbol, type, field,
      { ...modules, moduleId: 'm1' }, { ...driver, symbolPath: '' }, field, close)
  assert.equal(success(before).modules[0].attempted, false)
  assert.ok(['not_found', 'exports'].includes(success(missing).module.symbolState))
  assert.equal(missing.data.module.expectedFrom, 'image')
  assert.equal(missing.data.module.pdbPath, undefined)
  assert.equal(success(fromPe).from, 'image')
  assert.equal(fromPe.data.forwarded, false)
  assert.equal(success(invalid).module.symbolState, 'mismatch')
  assert.notEqual(invalid.data.module.pdbGuid, invalid.data.module.candidatePdbGuid)
  denied(rejected)
  const record = success(actual).module
  if (noDia && record.symbolState !== 'matched') {
    assert.match(record.reason, /DIA|运行库/)
    assert.equal(actual.complete, false)
    denied(payload)
  } else {
    assert.equal(record.symbolState, 'matched', JSON.stringify(record))
    assert.equal(actual.complete, true)
    assert.equal(record.hasTypes, true)
    assert.equal(record.pdbGuid, record.actualPdbGuid)
    assert.equal(record.pdbAge, record.actualPdbAge)
    assert.equal(record.pdbKey, record.pdbGuid + record.pdbAge.toString(16).toUpperCase())
    assert.equal(record.pdbPath.toLowerCase(), join(sample.dir, 'ExampleIO.pdb').toLowerCase())
    assert.equal(record.source.toLowerCase(), sample.dir.toLowerCase())
    assert.equal(success(label).address, fromPe.data.address)
    assert.equal(success(info).size, 16)
    assert.equal(success(payload).size, 8)
    assert.equal(payload.data.offset, 8)
    assert.equal(success(afterReload).modules[0].symbolState, 'matched')
  }
  assert.notEqual(success(revoked).module.symbolState, 'matched')
  denied(stale)
  assert.ok(readFileSync(join(sample.dir, 'ExampleIO.sys')).equals(sample.pe))
  assert.ok(readFileSync(join(sample.dir, 'ExampleIO.pdb')).equals(sample.pdb))

  // 若 RSDS 实际保存在转储页中，无须提供本机 PE 即可核验候选 PDB。
  const pdbOnly = join(workspace, 'pdb-only')
  mkdirSync(pdbOnly)
  writeFileSync(join(pdbOnly, 'ExampleIO.pdb'), sample.pdb)
  const [, entry, fromDump, withPdb, resolved] = session(dumpWithImage(sample), open,
    { ...modules, moduleId: 'm1' }, exported, { ...driver, symbolPath: pdbOnly }, fault, close)
  const local = success(entry).modules[0]
  assert.equal(local.expectedFrom, 'dump')
  assert.equal(local.imagePath, undefined)
  assert.equal(local.namedExports, 1)
  assert.equal(success(fromDump).from, 'dump')
  assert.equal(fromDump.data.address, fromPe.data.address)
  assert.equal(success(withPdb).module.candidatePdbGuid, local.pdbGuid)
  // 保存 PE 页而非正常的栈，DbgEng 有可能返回成功和多帧，不能据此声称完整。
  const [, oddStack] = session(dumpWithImage(sample), open, stack, close)
  assert.ok(success(oddStack).frames.length)
  assert.equal(oddStack.complete, false)
  if (oddStack.data.frames.some(frame => frame.mapping !== 'unique')) assert.match(oddStack.reason, /无法唯一映射/)
  if (!noDia) {
    assert.equal(withPdb.data.module.symbolState, 'matched')
    assert.ok(success(resolved).symbol.endsWith('!KdaTestExport'))
  }
})

test('真实 DbgEng 与采集器联动，复核延迟加载、重开后按需恢复、动作与维护分账', async t => {
  const unregister = register()
  const { EnginePool } = await import('../src/main/v2/bridge.ts')
  const { Collector } = await import('../src/main/v2/collector.ts')
  const { inspect, bindLocalProbe, localWorker } = await import('../src/main/v2/files.ts')
  const { newCase, addSample, Journal } = await import('../src/main/v2/journal.ts')
  const pool = new EnginePool({ exe: executable, scratch: workspace })
  const gate = localWorker(executable)
  bindLocalProbe(gate.check)
  try {
    assert.deepEqual(await Promise.all([gate.check(dir, 'directory'), gate.check(dir, 'file'),
      gate.check(workspace, 'directory')]), [true, false, true])
    const { describe } = await import('../src/main/v2/judgment.ts')
    const { powerThreadAddressMatch, powerThreadVerified } = await import('../src/shared/v2/operation.ts')
    async function examine(scenes, symbols) {
      const record = newCase('现场证据核验')
      const collector = new Collector(new Journal(record), { pool })
      const signal = new AbortController().signal
      for (const [name, bytes] of Object.entries(scenes)) {
        const path = join(dir, name + '.dmp')
        writeFileSync(path, bytes)
        const added = addSample(record, await inspect(path))
        if (symbols) added.roots = [symbols]
      }
      await collector.initial(record.samples, signal)
      for (const s of record.samples) {
        assert.ok(s.open, s.error)
        assert.equal(s.moduleCoverage, 'complete', s.error)
        if (symbols) await collector.resymbol(s, ['m0'], signal, '核验 22621.382 公开类型')
      }
      return { record, collector, signal }
    }
    await t.test('0x9F/3 无类型时保留当前 CPU 的停机栈，不能以此提名请求责任模块', async () => {
      const { record } = await examine({ 'power-no-types': powerFixture('power') })
      const [s] = record.samples
      const stack = s.stacks.find(st => st.value.threadId === 'current')
      assert.ok(stack?.value.frames.some(f => f.moduleId === 'm1'), '对照要求停机栈保留 ExampleIO')
      assert.equal(s.power.value.layers.length, 0)
      assert.equal(s.power.value.threadId, undefined)
      assert.deepEqual(describe(s).candidates, [])
      assert.match(describe(s).gaps.join(' '), /当前 CPU.*请求/)
    })
    await t.test('无 PDB 的 PnP 同址只算同址，访问违规缺参和零执行均保留部分证据', async () => {
      const { record, collector, signal } = await examine({
        'no-types': powerFixture('pnp'), 'short-av': faultAccessFixture('short'), 'execute-zero': executeZeroFixture()
      })
      const [holder, malformed, zero] = record.samples
      await collector.run({ sample: holder.id, op: 'threads' }, '比对调试器线程与参数', signal)
      const match = powerThreadAddressMatch(holder)
      assert.ok(match?.row.current)
      assert.equal(holder.power.value.threadObject, 'not_checked')
      assert.equal(holder.power.value.threadId, undefined)
      assert.equal(powerThreadVerified(holder), false)
      assert.equal(describe(holder).level, 'limited')
      assert.ok(match.refs.every(ref => describe(holder).refs.includes(ref)))
      assert.deepEqual(describe(holder).candidates, [])
      assert.match(describe(malformed).gaps.join(' '), /访问违规.*缺少/)
      assert.equal(malformed.fault.value.accessStatus, 'missing_parameters')
      assert.match(describe(zero).summary, /零地址执行/)
      assert.deepEqual(describe(zero).candidates, [])
      for (const s of [malformed, zero]) {
        assert.equal(record.evidence.find(e => e.id === s.fault.ref).coverage, 'partial')
      }
      await collector.run({ sample: zero.id, op: 'faultDetails' }, '核对零执行目标', signal)
      assert.equal(zero.fault.value.targetClass, 'zero')
      assert.equal(zero.fault.value.targetPage, 'not_checked')
      pool.close()
    })
    if (publicTests) await t.test('已核验 PDB 后仍拒绝错误类型的持锁线程，正常线程和链末端未见可区分', async () => {
      const wrong = powerFixture('pnp', legacy)
      wrong[0x17800] = 3
      const absent = powerFixture('power', legacy)
      absent.writeBigUInt64LE(0n, 0x17118)
      const { record, collector, signal } = await examine({
        'typed': powerFixture('pnp', legacy), 'other-kind': wrong, 'absent-device': absent
      }, symbolPath)
      const [holder, malformed, request] = record.samples
      assert.ok(powerThreadVerified(holder))
      assert.equal(describe(holder).level, 'linked')
      assert.ok(describe(holder).candidates.some(c => c.name === 'ExampleIO.sys' && c.reason.includes('持锁线程')))
      await collector.run({ sample: malformed.id, op: 'threads' }, '不能把当前线程编号补回持锁位置', signal)
      assert.ok(powerThreadAddressMatch(malformed)?.row.current)
      assert.equal(malformed.power.value.threadObject, 'unavailable')
      assert.equal(malformed.power.value.threadId, undefined)
      assert.equal(powerThreadVerified(malformed), false)
      assert.deepEqual(describe(malformed).candidates, [])
      assert.equal(request.power.value.pdoCheck, 'not_seen')
      assert.match(describe(request).gaps.join(' '), /PDO.*未见/)
      assert.ok(describe(request).candidates.some(c => c.name === 'ExampleIO.sys' && c.role === 'request'))
      pool.close()
    })
    const file = newCase('生成的驱动和长列表')
    const journal = new Journal(file)
    const collector = new Collector(journal, { pool })
    const signal = new AbortController().signal
    const sample = buildExample(workspace, 3)
    for (const [i, data] of [sample.dump, manyModules(), fixtureDump({ code: 0x3b })].entries()) {
      const path = join(dir, 'generated-' + i + '.dmp')
      writeFileSync(path, data)
      const added = addSample(file, await inspect(path))
      if (!i) added.roots = [sample.dir]
    }
    await collector.initial(file.samples, signal)
    const [s, large, service] = file.samples
    assert.ok(service.stacks.some(x => x.value.threadId === 'exception'), service.error)
    assert.equal(service.fault.value.contextIP, 'match')
    const decision = file.judgments.at(-1).findings.find(f => f.target === service.id)
    assert.equal(decision.level, 'linked')
    assert.match(decision.summary, /保存的 RIP/)
    assert.ok(decision.gaps.some(g => g.includes('仅取得栈顶')))
    assert.equal(large.moduleCoverage, 'complete', large.error)
    assert.equal(large.modules.length, 301)
    assert.equal(large.fault.value.moduleId, 'm300')
    assert.equal(file.evidence.filter(e => e.target === large.id && e.op === 'modules').length, 2)
    assert.equal(file.evidence.filter(e => e.op === 'symbol-refresh').length, 0)
    if (noDia && s.modules[1]?.symbolState !== 'matched') return
    assert.equal(s.modules[1]?.symbolState, 'matched', s.error)
    assert.match(s.fault.value.symbol, /!KdaTestExport$/)
    const before = file.evidence.length, original = s.moduleRefs.m1
    pool.close(s.id)
    const action = { ...lookup('m1', 'field', 'KdaTestInfo', 'Payload'), sample: s.id }
    const step = await collector.run(action, '重开后的字段查询', signal)
    const records = file.evidence.slice(before)
    assert.deepEqual(records.map(e => e.op), ['reopen', 'session-module', 'session-reload', 'lookup'])
    assert.equal(records[1].replaces, original)
    assert.equal(records[2].replaces, records[1].id)
    assert.equal(s.moduleRefs.m1, records[2].id)
    assert.deepEqual(step.refs, [records[3].id])
    assert.equal(s.lookups.at(-1).value.offset, 8)
    assert.equal(s.modules[1].symbolState, 'matched')
    for (const entry of records.slice(1)) {
      const { command, response } = JSON.parse(journal.raw(entry.id))
      assert.equal(command.moduleId, 'm1')
      assert.equal(command.op, response.op)
      assert.equal(entry.instance, records[0].instance)
    }
    await collector.run({ ...action, field: 'Header' }, '同一实例的另一个字段', signal)
    assert.deepEqual(file.evidence.slice(before + 4).map(e => e.op), ['lookup'])
    assert.equal(s.lookups.at(-1).value.offset, 0)
    const priorEpoch = s.epoch
    const priorModule = s.moduleRefs.m1
    await collector.resymbol(s, ['m1'], signal, '使用原目录复核符号')
    assert.equal(s.epoch, priorEpoch + 1)
    assert.notEqual(s.moduleRefs.m1, priorModule)
    assert.equal(s.modules[1].symbolState, 'matched')
    assert.equal(s.lookups.length, 2)
    const view = structuredClone(s)
    await assert.rejects(collector.resymbol(s, ['m1'], signal, '添加失效目录', {
      roots: [...s.roots, join(dir, '不存在的目录')], publicSymbols: false
    }), /保留上次调查视图/)
    assert.deepEqual(s, view)
    assert.equal(file.evidence.at(-1).op, 'symbol-rollback')
  } finally {
    pool.close()
    gate.close()
    await unregister()
  }
})

const modern = resolve('.tmp/v2-public-22621')
const legacy = publicTests && !existsSync(join(modern, 'ntoskrnl.exe', 'C90790D61047000', 'ntoskrnl.exe'))
const symbolPath = legacy ? resolve('.tmp/public-check/cache') : modern
if (publicTests) {
  const pubOpen = { ...open, symbolPath }
  test('0x9F/4 PnP 持锁线程要求已核验 ETHREAD，拒绝零指针、缺页或错误类型', () => {
    for (const mode of ['type', 'zero', 'missing', 'ok']) {
      const fixture = powerFixture('pnp', legacy)
      if (mode === 'type') fixture[0x17800] = 3
      if (mode === 'zero') fixture.writeBigUInt64LE(0n, 0x50)
      if (mode === 'missing') fixture.writeBigUInt64LE(0xffff840000a00000n, 0x50)
      const [, , base, detail] = session(fixture, pubOpen, kernel, power, operation, close)
      for (const item of [base, detail]) {
        const p = success(item)
        assert.equal(p.triageVerified, true)
        assert.equal(p.threadObject, mode === 'ok' ? 'verified' : 'unavailable', JSON.stringify(p))
        assert.equal(!!p.threadId, mode === 'ok')
        if (mode !== 'ok') {
          assert.equal(item.complete, false)
          assert.equal(p.threadState, undefined)
        }
      }
    }
  })
  test('0x9F/3 活动 IRP 设备与 PDO 链分别核验，截断、成环和完整未见分别标注', () => {
    for (const [mode, expected] of [['absent','not_seen'], ['hole','incomplete'], ['cycle','incomplete'],
      ['match','matched'], ['partial-match','matched'], ['invalid-slot','unknown']]) {
      const fixture = powerFixture(mode === 'invalid-slot' ? mode : 'power', legacy)
      if (mode === 'absent') fixture.writeBigUInt64LE(0n, 0x17118)
      if (mode === 'hole') fixture.writeBigUInt64LE(0xffff840000a00000n, 0x17118)
      if (mode === 'cycle') fixture.writeBigUInt64LE(0xffff840000002100n, 0x17118)
      if (mode === 'partial-match') fixture.writeBigUInt64LE(0xffff840000a00000n, 0x17418)
      const [, , base, detail] = session(fixture, pubOpen, kernel, power, operation, close)
      for (const item of [base, detail]) {
        const p = success(item)
        if (mode !== 'invalid-slot') assert.equal(p.layers[0].module, 'ExampleIO.sys')
        assert.equal(item.complete, mode === 'match', item.reason)
        assert.equal(p.pdoCheck, expected, JSON.stringify(p))
      }
    }
  })
  test('复用已核验字段布局，67 个线程跨页可见，逐项检查进程、对象类型与等待态', () => {
    // 复用 22621 专用的合成模板，以转储尾部的新数据区容纳 67 个互不重叠的线程对象。
    const dump = powerFixture('pnp', legacy)
    const memory = 0x1b000, first = 0x800, second = 0x1700, head = 0x15e0, stride = 0x700
    const addresses = [first, ...Array.from({ length: 66 }, (_, i) => second + i * stride)]
    const q = (field, pointer) => dump.writeBigUInt64LE(0xffff840000002000n + BigInt(pointer), memory + field)
    dump.copy(dump, memory, 0x17000, 0x19000)
    dump.writeUInt32LE(memory, 0x2028)
    dump.writeUInt32LE(0x20000, 0x202c)
    for (const [index, address] of addresses.entries()) {
      if (index > 1) dump.copy(dump, memory + address, memory + second, memory + second + stride)
      q(address + 0x538, index === addresses.length - 1 ? head : addresses[index + 1] + 0x538)
      q(address + 0x540, index === 0 ? head : addresses[index - 1] + 0x538)
      dump.writeBigUInt64LE(100n + BigInt(index), memory + address + 0x4d0)
    }
    q(head + 8, addresses.at(-1) + 0x538)
    dump[memory + addresses[64] + 0x184] = 2
    const [, , a, b] = session(dump, pubOpen, kernel, { ...threads, limit: '64' }, { ...threads, offset: '64' }, close)
    assert.equal(success(a).total, 67, a.reason)
    assert.equal(a.data.nextOffset, 64)
    assert.equal(a.complete, true, a.reason)
    assert.equal(success(b).threads.length, 3)
    assert.equal(b.data.threads[0].state, 2)
    assert.equal(b.data.threads[0].waitReason, undefined)
    assert.deepEqual([...a.data.threads, ...b.data.threads].map(t=>Number(BigInt(t.tid))), addresses.map((_,i)=>100+i))
    dump[memory + addresses[7]] = 0
    dump.writeBigUInt64LE(999n, memory + addresses[18] + 0x4c8)
    const [, , partial] = session(dump, pubOpen, kernel, threads, close)
    assert.equal(success(partial).total, 65)
    assert.equal(partial.complete, false)
    assert.equal(partial.data.threads.some(t => [107,118].includes(Number(BigInt(t.tid)))), false)
    // 先由 /4 参数中的已验证对象登记 t0，再让进程列表给出不符的 PID。
    // 既有对象仍可独立取证，但必须拒绝给它补上错误的进程关联。
    const conflict = powerFixture('pnp', legacy)
    conflict.writeBigUInt64LE(999n, 0x17800 + 0x4c8)
    const [, , prior, checked] = session(conflict, pubOpen, kernel, power, threads, close)
    const held = success(checked).threads.find(t=>t.id===success(prior).threadId)
    assert.ok(held)
    assert.equal(held.process, undefined)
    assert.equal(checked.complete, false)
    assert.ok(checked.data.threads.some(t=>t.process))
  })
  test('0x9F 追加操作独立核对电源目标、回调地址和线程等待态，拒绝外部地址', () => {
    for (const mode of ['power', 'resume', 'wrong-operation', 'unknown-completion', 'other-request', 'pnp', 'running']) {
      const fixture = powerFixture(mode === 'running' ? 'pnp' : mode, legacy)
      if (mode === 'running') fixture[0x17800 + 0x184] = 2
      const [, , base, detail, deniedPointer] = session(fixture, pubOpen, kernel, power, operation, { ...operation, threadId:'t0' }, close)
      assert.equal(success(base).detailed, undefined)
      const p = success(detail)
      assert.equal(p.detailed, true)
      assert.equal(p.threadState, mode === 'running' ? 2 : 5)
      assert.equal(p.threadWaitReason, mode === 'running' ? undefined : 7)
      denied(deniedPointer)
      if (p.subtype === 4) {
        assert.deepEqual(p.layers, [])
        assert.equal(p.irp, undefined)
        continue
      }
      const layer = p.layers[0]
      assert.equal(base.data.layers[0].targetState, undefined)
      assert.equal(detail.complete, ['power','resume'].includes(mode), detail.reason)
      if (mode === 'other-request') {
        assert.equal(layer.completionRoutine, undefined)
        assert.equal(layer.targetState, undefined)
        continue
      }
      assert.equal(layer.targetState, mode === 'wrong-operation' ? undefined : mode === 'resume' ? 1 : 4)
      assert.equal(layer.moduleId, 'm1')
      assert.equal(layer.completionControl, 0xe0)
      assert.equal(layer.completionMapping, mode === 'unknown-completion' ? 'missing' : 'unique')
      assert.equal(layer.completionModuleId, mode === 'unknown-completion' ? undefined : 'm0')
    }
    denied(session(powerFixture('power', legacy), open, operation, close)[1])
  })
  test('公开 22621.382 内核，独立核验实际 PDB 与 DBI Age，交叉检查导出与符号地址', () => {
    const [, loaded, exported, symbol, field] = session(powerFixture('power', legacy), pubOpen, kernel,
      lookup('m0', 'export', 'KeBugCheckEx'), lookup('m0', 'symbol', 'KeBugCheckEx'),
      lookup('m0', 'field', '_IRP', 'Tail.Overlay.CurrentStackLocation'), close)
    const nt = success(loaded).module
    assert.equal(nt.symbolState, 'matched', JSON.stringify(nt))
    assert.equal(nt.imageKey, 'C90790D61047000')
    assert.equal(nt.version, '10.0.22621.382')
    assert.equal(nt.versionFrom, 'image')
    assert.ok(nt.namedExports > 0)
    assert.equal(nt.pdbName, 'ntkrnlmp.pdb')
    assert.equal(nt.pdbKey, 'EE6818EBC82F1F08BA8EBB2FD12196C01')
    assert.equal(nt.actualPdbAge, 1)
    assert.equal(nt.actualPdbInfoAge, 5)
    assert.equal(nt.actualPdbDbiAge, 1)
    assert.equal(nt.actualPdbGuid, nt.pdbGuid)
    assert.equal(success(exported).address, success(symbol).address)
    assert.equal(success(field).offset, 0xb8)
  })

  test('0x9F/3 区分有效的活动 IRP 层、PDO 附加链、错误槽、非电源请求和非基址映像', () => {
    const [, , valid, list] = session(powerFixture('power', legacy), pubOpen, kernel, power, threads, close)
    const data = success(valid)
    assert.equal(valid.complete, true, valid.reason)
    assert.equal(data.triageVerified, true)
    assert.equal(data.layers.find(l => l.current).module, 'ExampleIO.sys')
    assert.deepEqual(data.devices.map(d => d.moduleId), ['m0', 'm1'])
    assert.equal(data.devices[1].device, data.layers[0].device)
    assert.equal(success(list).threads[0].id, data.threadId)
    assert.equal(list.data.scope, 'process_list')
    assert.equal(list.data.threads[0].waitReason, 7)
    for (const mode of ['invalid-slot', 'other-request', 'wrong-image']) {
      const [, , check] = session(powerFixture(mode, legacy), pubOpen, kernel, power, close)
      assert.equal(success(check).layers.some(layer => layer.moduleId), false, mode)
      assert.equal(check.complete, false)
    }
    if (!legacy) {
      const [, , partial] = session(windowsFixture('power'), pubOpen, kernel, power, close)
      assert.equal(success(partial).layers[0].module, 'ExampleIO.sys')
      assert.equal(partial.complete, false)
    }
  })

  test('0x9F/4 锁线程、PnP 队列、线程分页、缺失上下文和失效线程 ID', () => {
    const [, , observation, first, next, other, current, , stale] = session(powerFixture('pnp', legacy), pubOpen,
      kernel, power, { ...threads, limit: '1' }, { ...threads, offset: '1' }, { ...stack, threadId: 't1' },
      stack, kernel, { ...stack, threadId: 't0' }, close)
    const pnp = success(observation)
    assert.equal(pnp.subtype, 4)
    assert.equal(pnp.timeoutSeconds, 600)
    assert.equal(pnp.triageVerified, true)
    assert.ok(pnp.completionQueue)
    assert.equal(pnp.irp, undefined)
    assert.deepEqual(pnp.layers, [])
    assert.equal(success(first).threads[0].id, pnp.threadId)
    assert.equal(first.data.threads[0].address, pnp.blockedThread)
    assert.equal(first.data.nextOffset, 1)
    assert.equal(success(next).threads[0].id, 't1')
    assert.equal(next.data.nextOffset, null)
    denied(other)
    assert.equal(success(current).frames[0].moduleId, 'm1')
    denied(stale)
  })
}
