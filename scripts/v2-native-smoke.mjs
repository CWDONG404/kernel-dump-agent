// 该测试从不联网、不读取用户转储。--public-cache 仅使用已经准备好的微软公开符号缓存。
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { after, test } from 'node:test'

import { fixtureDump, windowsFixture } from './fixture-dump.mjs'
import { buildExample, dumpWithImage, environment, powerFixture } from './v2-native-fixture.mjs'

const publicTests = process.argv.includes('--public-cache')
const noDia = process.argv.includes('--no-dia')
const archive = process.argv.includes('--archive')
const executable = archive
  ? resolve(process.env.KDA_PACKAGE_PATH || 'release/win-unpacked', 'resources/native/dump-engine.exe')
  : resolve('resources/native/dump-engine.exe')
const workspace = mkdtempSync(join(tmpdir(), 'kda-v2-native-'))
const dir = join(workspace, '合成样本')
mkdirSync(dir)
const dumpPath = join(dir, '蓝屏样本 01.dmp')
const options = { cwd: dirname(executable), windowsHide: true, env: environment(), timeout: 35_000 }
after(() => {
  assert.equal(dirname(resolve(workspace)), resolve(tmpdir()))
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
const kernel = { op: 'reload', moduleId: 'm0' }
const driver = { op: 'reload', moduleId: 'm1' }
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
  const [, systemService] = session(fixtureDump({ code: 0x3b }), open, fault, close)
  assert.equal(success(systemService).contextIP, 'match')
  assert.equal(systemService.data.exceptionRecord, undefined)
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
  if (!noDia) {
    assert.equal(withPdb.data.module.symbolState, 'matched')
    assert.ok(success(resolved).symbol.endsWith('!KdaTestExport'))
  }
})

if (publicTests) {
  const modern = resolve('.tmp/v2-public-22621')
  const legacy = !existsSync(join(modern, 'ntoskrnl.exe', 'C90790D61047000', 'ntoskrnl.exe'))
  const symbolPath = legacy ? resolve('.tmp/public-check/cache') : modern
  const pubOpen = { ...open, symbolPath }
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
