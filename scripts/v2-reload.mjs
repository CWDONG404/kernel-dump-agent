// 只使用本项目生成的无入口 PE/PDB、合成转储，以及已核验的 22621.382 离线缓存。
// 不下载、不枚举目录，不从其他目录回退取文件，不运行合成驱动。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { after, before, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { register } from 'tsx/esm/api'
import { windowsFixture } from './fixture-dump.mjs'
import { buildExample, powerFixture } from './v2-native-fixture.mjs'

const unregister = register()
const { assets } = await import('./v2-eval/material.ts')
const { EnginePool } = await import('../src/main/v2/bridge.ts')
const { Collector } = await import('../src/main/v2/collector.ts')
const { bindLocalProbe, inspect, localTarget, localWorker } = await import('../src/main/v2/files.ts')
const { Journal, addSample, newCase } = await import('../src/main/v2/journal.ts')
const { openLocalFile, sameFile } = await import('../src/main/v2/symbol-source/identity.ts')
const root = resolve('.tmp')
const exe = resolve('resources/native/dump-engine.exe')
const fresh = () => new AbortController().signal
let gate, work, build, cache

before(async () => {
  await mkdir(root, { recursive: true })
  work = await mkdtemp(join(root, 'v2-reload-'))
  gate = localWorker(exe)
  bindLocalProbe(gate.check)
  cache = join(work, 'public')
  for (const [name, id, digest] of assets) {
    const path = await localTarget(join(root, 'v2-public-22621', name, id, name), 'file')
    const file = await openLocalFile(path, name.endsWith('.pdb') ? 'pdb' : 'kernel')
    try {
      assert.ok((await file.stat()).size < 128 * 1024 * 1024)
      const bytes = await file.readFile()
      await sameFile(file, path)
      assert.equal(createHash('sha256').update(bytes).digest('hex'), digest)
      const dir = join(cache, name, id)
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, name), bytes, { flag: 'wx' })
    } finally {
      await file.close()
    }
  }
  build = buildExample(work, 9)
})

after(async () => {
  gate?.close()
  await unregister()
  if (work) {
    assert.equal(dirname(resolve(work)), root)
    assert.ok(basename(work).startsWith('v2-reload-'))
    await rm(work, { recursive: true, force: true, maxRetries: 3 })
  }
})

// 仅替换合成模块表的已知条目。0x9F 仍使用该专用模板中的 IRP、设备和线程页。
function fixture(mode) {
  const fault = mode.startsWith('7e')
  const data = fault ? Buffer.from(build.dump) : powerFixture(mode.startsWith('power') ? 'power' : mode)
  const nt = windowsFixture()
  for (const field of [0x48, 0x88]) {
    const kernel = 0x19000 + field,
      driver = 0x19090 + field
    nt.copy(data, kernel, kernel, kernel + 4)
    build.dump.copy(data, driver, driver, driver + 4)
  }
  if (mode.endsWith('-no-frame')) {
    // 当前 CPU 栈只包含 nt，故障模块只能来自 IRP 或已保存的参数。7E 缺少完整 CONTEXT 页。
    data.writeBigUInt64LE(0xfffff80110012000n, 0x348 + 0xf8)
    if (fault) data.writeBigUInt64LE(0xffff840000302200n, 0x58)
  } else if (mode === '7e-secondary') {
    // 私有模块只参与用户补查，既不在栈内，也不是此次异常位置。
    for (const offset of [0x48, 0x348 + 0xf8, 0xf10, 0x17110, 0x17200 + 0xf8])
      data.writeBigUInt64LE(0xfffff80110012000n, offset)
  } else if (!fault) data.writeBigUInt64LE(build.dump.readBigUInt64LE(0x48), 0x348 + 0xf8)
  return data
}

async function open(t, mode) {
  const dir = await mkdtemp(join(work, 'test-'))
  const data = fixture(mode),
    path = join(dir, 'generated.dmp')
  await writeFile(path, data, { flag: 'wx' })
  const pool = new EnginePool({ exe, scratch: dir })
  t.after(async () => {
    pool.close()
    assert.ok((await readFile(path)).equals(data))
  })
  const file = newCase('只刷新一个模块')
  const sample = addSample(file, await inspect(path))
  const journal = new Journal(file)
  const collector = new Collector(journal, { pool })
  await collector.initial([sample], fresh())
  assert.equal(sample.moduleCoverage, 'complete', sample.error)
  const paths = { roots: [build.dir], publicRoots: [cache], publicSymbols: true }
  await collector.resymbol(sample, ['m0', 'm1'], fresh(), '加入两个构建目录', paths)
  assert.deepEqual(
    sample.modules.map((m) => m.symbolState),
    ['matched', 'matched']
  )
  const run = (op, fields = {}) => collector.run({ sample: sample.id, op, ...fields }, '重载前的核验', fresh())
  if (!mode.startsWith('7e')) await run('powerDetails')
  await run('lookup', { moduleId: 'm1', kind: 'field', name: 'KdaTestInfo', field: 'Payload' })
  assert.equal(sample.lookups.at(-1)?.value.offset, 8)
  return { sample, collector, file, journal, pool }
}

function observation(s) {
  const p = s.power?.value,
    f = s.fault?.value
  return {
    symbols: s.modules.map((m) => m.symbolState),
    context: f?.contextIP,
    record: f?.exceptionRecord,
    driver: f?.moduleId,
    function: f?.symbol,
    displacement: f?.displacement,
    field: s.lookups.at(-1)?.value.offset,
    triage: p?.triageVerified,
    thread: p?.threadObject,
    state: p?.threadState,
    irp: p?.layers.find((l) => l.current)?.moduleId,
    device: p?.pdoCheck,
    detail: p?.detailed,
    linkedStack: p?.threadId
      ? s.stacks.some((st) => st.value.threadId === p.threadId && st.value.frames.length)
      : undefined
  }
}

for (const mode of ['power', 'pnp', '7e', 'power-no-frame', '7e-no-frame']) {
  test(mode + ' 单模块重载保留先前已核实的内核类型、故障位置和私有字段', async (t) => {
    const { sample, collector, file } = await open(t, mode)
    const before = observation(sample),
      epoch = sample.epoch,
      start = file.evidence.length
    if (mode.startsWith('7e')) {
      assert.equal(before.context, mode === '7e' ? 'match' : 'missing')
      assert.equal(before.record, 'match')
      assert.match(before.function, /!KdaTestExport$/)
    } else {
      assert.equal(before.thread, 'verified')
      assert.equal(before.state, 5)
      assert.equal(before.triage, true)
      // /3 的请求关联线程没有可展开的换出上下文，/4 的持锁线程与当前线程同址且类型有效。
      assert.equal(before.linkedStack, mode === 'pnp')
      if (mode.startsWith('power')) assert.equal(before.device, 'matched')
    }
    await collector.resymbol(
      sample,
      [mode.startsWith('7e') || mode === 'power-no-frame' ? 'm0' : 'm1'],
      fresh(),
      '只重载一个模块'
    )
    const after = observation(sample)
    const newRows = file.evidence.slice(start)
    const reloads = newRows.filter((row) => row.op === 'reload')
    t.diagnostic(JSON.stringify({ before, after, actions: newRows.map((e) => e.op) }))
    assert.equal(sample.epoch, epoch + 1)
    assert.deepEqual(after, before)
    assert.ok(newRows.some((row) => row.id === sample.lookups.at(-1).ref && row.epoch === sample.epoch))
    assert.ok(newRows.some((row) => row.id === (sample.fault ?? sample.power).ref && row.epoch === sample.epoch))
    // 在本夹具中 nt 可随打开自动匹配。此时不应额外强制加载同一符号。
    if (mode === 'power' || mode === 'pnp') assert.equal(reloads.length, 1)
    if (mode.endsWith('-no-frame')) {
      assert.equal(reloads.length, 2)
      assert.equal(reloads[1].title, '恢复依赖符号 · ExampleIO.sys')
      assert.equal(reloads[1].id, sample.moduleRefs.m1)
    }
  })
}

async function moveGenerated(from, to) {
  // 仅移动本次生成的可控副本。引擎关闭后 Windows 仍可能短暂持有文件锁。
  for (const path of [from, to]) assert.ok(resolve(path).startsWith(resolve(work) + '\\'))
  for (let attempt = 0; ; ++attempt) {
    try {
      await rename(from, to)
      break
    } catch (e) {
      if (!['EBUSY', 'EPERM', 'EACCES'].includes(e.code) || attempt >= 20) throw e
      await delay(50)
    }
  }
}

test('重开时隔离缓存内的 nt PDB 不再可读，避免用只有参数的观察覆盖已核 IRP；还原后可重试', async (t) => {
  const { sample, collector, file, pool } = await open(t, 'power')
  const epoch = sample.epoch,
    before = observation(sample)
  assert.equal(before.device, 'matched')
  const [name, key] = assets.find(([name]) => name.endsWith('.pdb'))
  const pdb = join(cache, name, key, name),
    temporary = join(work, '暂存的测试副本.pdb')
  pool.close()
  await moveGenerated(pdb, temporary)
  try {
    let error
    try {
      await collector.resymbol(sample, ['m1'], fresh(), '外部移动了缓存文件')
    } catch (e) {
      error = e
    }
    t.diagnostic(JSON.stringify({ before, after: observation(sample), rolledBack: !!error }))
    assert.match(error?.message ?? '', /保留上次调查视图/)
    assert.equal(sample.epoch, epoch)
    assert.deepEqual(observation(sample), before)
    assert.equal(file.evidence.at(-1).op, 'symbol-rollback')
  } finally {
    pool.close()
    await moveGenerated(temporary, pdb)
  }
  await collector.resymbol(sample, ['m1'], fresh(), '恢复本地副本后重试')
  assert.equal(sample.epoch, epoch + 1)
  assert.deepEqual(observation(sample), before)
})

test('非现场模块的字段查询失效时接受新的有效位置，标明缺口并保留旧记录', async (t) => {
  const { sample, collector, file, journal, pool } = await open(t, '7e-secondary')
  assert.equal(sample.fault.value.moduleId, 'm0')
  const previous = sample.lookups.at(-1).ref,
    epoch = sample.epoch
  const pdb = join(build.dir, 'ExampleIO.pdb'),
    temporary = join(work, '暂存的自有文件.pdb')
  pool.close()
  await moveGenerated(pdb, temporary)
  try {
    await collector.resymbol(sample, ['m0'], fresh(), '复查内核，旧辅助字段缺失')
    assert.equal(sample.epoch, epoch + 1)
    assert.equal(sample.status, 'partial')
    assert.equal(sample.fault.value.moduleId, 'm0')
    assert.equal(sample.fault.value.contextIP, 'match')
    assert.equal(sample.modules[0].symbolState, 'matched')
    assert.notEqual(sample.modules[1].symbolState, 'matched')
    assert.equal(sample.lookups.length, 0)
    assert.equal(JSON.parse(journal.raw(previous)).response.data.offset, 8)
    assert.ok(
      file.evidence.some((e) => e.op === 'lookup' && e.coverage === 'failed' && sample.coverageRefs.includes(e.id))
    )
    assert.ok(
      file.evidence.some(
        (e) => e.op === 'reload' && e.coverage === 'partial' && sample.coverageRefs.includes(e.id)
      )
    )
  } finally {
    pool.close()
    await moveGenerated(temporary, pdb)
  }
})

test('主动移除私有目录后新会话仅保留公开缓存，再次明确添加才能恢复私有符号', async (t) => {
  const { sample, collector, journal, file } = await open(t, '7e-no-frame')
  const start = file.evidence.length
  await collector.resymbol(sample, ['m0'], fresh(), '撤回私有目录', {
    roots: [],
    publicRoots: [cache],
    publicSymbols: true
  })
  assert.deepEqual(sample.roots, [])
  assert.equal(JSON.parse(journal.raw(sample.open.ref)).response.data.symbolPath, cache)
  assert.equal(file.evidence.slice(start).filter((e) => e.op === 'reload').length, 1)
  assert.equal(sample.modules[1].pdbPath, undefined)
  assert.equal(sample.fault.value.moduleId, 'm1')
  assert.equal(sample.fault.value.symbol, undefined)
  await collector.resymbol(sample, ['m1'], fresh(), '再次显式添加构建目录', {
    roots: [build.dir],
    publicRoots: [cache],
    publicSymbols: true
  })
  assert.match(sample.fault.value.symbol, /!KdaTestExport$/)
})

test('显式禁用公开目录后不恢复原 nt 授权，保留能独立读取的参数和私有查询；恢复授权可重新调查', async (t) => {
  const { sample, collector, journal } = await open(t, 'pnp')
  const before = observation(sample)
  assert.equal(before.thread, 'verified')
  await collector.resymbol(sample, ['m1'], fresh(), '关闭公开缓存', {
    roots: [build.dir],
    publicRoots: [cache],
    publicSymbols: false
  })
  const current = observation(sample)
  assert.equal(sample.publicSymbols, false)
  assert.equal(sample.symbolSnapshot, undefined)
  assert.equal(sample.power.value.subtype, 4)
  assert.equal(current.thread, 'not_checked')
  assert.equal(current.field, 8)
  assert.equal(sample.power.value.threadId, undefined)
  assert.equal(JSON.parse(journal.raw(sample.open.ref)).response.data.symbolPath, build.dir)
  await collector.resymbol(sample, ['m0', 'm1'], fresh(), '重新授权公开缓存', {
    roots: [build.dir],
    publicRoots: [cache],
    publicSymbols: true
  })
  await collector.run({ sample: sample.id, op: 'powerDetails' }, '核实重新加载后的等待记录', fresh())
  assert.deepEqual(observation(sample), before)
})
