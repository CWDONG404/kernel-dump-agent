import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { EnginePool, Query } from '../src/main/v2/bridge'
import { Collector } from '../src/main/v2/collector'
import { inspect } from '../src/main/v2/files'
import { addSample, Journal, newCase, summary } from '../src/main/v2/journal'
import { ModelGateway } from '../src/main/v2/models'
import { SymbolManagement } from '../src/main/v2/symbol-management'
import { Vault } from '../src/main/v2/vault'
import { Workspace } from '../src/main/v2/workspace'
import type { CaseFile, IndexRow, Sample } from '../src/shared/v2/case'
import type { NativeModule } from '../src/shared/v2/native'

const guid = '00112233445566778899AABBCCDDEEFF'
const candidate = 'Private.Driver-Power.pdb'

// 仅生成核验需要的 MSF 目录、#1 和 #3 流。信息流 Age 较大，DBI Age 与同构建映像一致。
function makePdb() {
  const bytes = Buffer.alloc(7 * 512)
  bytes.write('Microsoft C/C++ MSF 7.00\r\n\x1aDS\0\0\0', 'latin1')
  const words = (offset: number, ...values: number[]) =>
    values.forEach((n, i) => bytes.writeUInt32LE(n, offset + i * 4))
  words(32, 512, 1, 7, 28, 0, 3)
  words(3 * 512, 4)
  words(4 * 512, 4, 0, 28, 0, 64, 5, 6)
  words(5 * 512, 20000404, 0, 2)
  Buffer.from('33221100554477668899AABBCCDDEEFF', 'hex').copy(bytes, 5 * 512 + 12)
  words(6 * 512, 0xffffffff, 19990903, 1)
  return bytes
}

// PDB 身份走真实本地解析器。引擎只返回本测试构造的数据，不会读取实际转储、加载 DLL 或联网。
async function setup(t: TestContext, secondGuid?: string) {
  const root = resolve('.tmp')
  await mkdir(root, { recursive: true })
  const dir = await mkdtemp(join(root, 'pdb-selection-'))
  t.after(async () => {
    assert.equal(dirname(dir), root)
    await rm(dir, { recursive: true, force: true })
  })
  const folder = join(dir, '自有符号')
  await mkdir(folder)
  const pdb = join(folder, candidate)
  await writeFile(pdb, makePdb())
  const path = join(dir, 'fixture.dmp')
  const header = Buffer.alloc(104)
  header.write('PAGEDU64')
  header.writeUInt32LE(0x8664, 0x30)
  await writeFile(path, header)
  const file = newCase('自有 PDB 选择')
  const s = addSample(file, await inspect(path))
  const journal = new Journal(file)
  const expected: NativeModule = {
    id: 'm0', index: 0, name: 'ExampleIO.sys', loaded: true, base: '0x1000', end: '0x2000',
    size: 4096, timestamp: 1, checksum: 3, symbolType: 'deferred', symbolState: 'deferred', attempted: false,
    pdbName: candidate.toUpperCase(), pdbGuid: guid, pdbAge: 1, expectedFrom: 'dump'
  }
  const modules = [expected]
  if (secondGuid) modules.push({ ...expected, id: 'm1', index: 1, name: 'OtherIO.sys', base: '0x3000', end: '0x4000',
    expectedFrom: 'image', pdbGuid: secondGuid })
  const outcome = { loaded: pdb, fail: false, actualGuid: guid }
  const roots: string[][] = []
  let fresh = true
  const reply = (op: string, data: unknown) => ({ id: 'test', ok: true, complete: true, output: '', elapsedMs: 1, op, data })
  const engine = {
    get instance() { return 'engine' + roots.length },
    async run(q: Query) {
      switch (q.op) {
        case 'stack': return reply(q.op, { threadId: 'current', truncated: false, contextRestored: true,
          frames: [{ index: 0, ip: '0x100', stack: '0x200', returnAddress: '0x0', mapping: 'missing' }] })
        case 'modules': return reply(q.op, { modules: structuredClone(modules), total: modules.length, loaded: modules.length,
          unloaded: 0, missing: [], offset: 0, nextOffset: null })
        case 'reload': {
          if (outcome.fail) throw new Error('合成重载失败')
          const before = modules.find(m => m.id === q.moduleId)!
          const module = outcome.loaded
            ? { ...before, attempted: true, symbolState: 'matched', symbolType: 'pdb', pdbPath: outcome.loaded,
                actualPdbGuid: outcome.actualGuid, actualPdbAge: 1, actualPdbInfoAge: 2, actualPdbDbiAge: 1 }
            : { ...before, attempted: true, symbolState: 'error', candidatePdbPath: pdb, candidatePdbGuid: guid, candidatePdbAge: 1 }
          return reply(q.op, { module, symbolPath: '' })
        }
        default: throw new Error('未预期的额外动作')
      }
    }
  }
  const pool = {
    async open(_s: Sample, paths: string[]) {
      if (!fresh) return { engine }
      fresh = false
      roots.push([...paths])
      return { engine, opened: reply('open', { code: 0x124, args: ['0', '0', '0', '0'], architecture: 'x64',
        build: 26100, processors: 1, dumpClass: 'Kernel', symbolPath: '', loaded: modules.length, unloaded: 0 }) }
    },
    close() { fresh = true }
  } as unknown as EnginePool
  const collector = new Collector(journal, { pool })
  const signal = new AbortController().signal
  await collector.initial([s], signal)
  assert.equal(s.status, 'ready')
  const manager = new SymbolManagement(collector, '', async () => assert.fail('私有 PDB 不应触发外发申请'), () => {})
  return { s, file, journal, manager, signal, pdb, folder, roots, outcome }
}

test('单文件入口不按驱动文件名、候选文件或已加载的副本猜测目标；未知身份、异名、卸载均不引入父目录', async t => {
  const { s, file, journal, manager, signal, pdb, folder, roots } = await setup(t)
  const original = s.modules[0]!
  const renamed = join(folder, 'ExampleIO.pdb')
  await writeFile(renamed, makePdb())
  for (const [name, patch] of [
    [renamed, {}],
    [pdb, { loaded: false }],
    [pdb, { symbolState: 'no_identity' }],
    [pdb, { pdbGuid: '0'.repeat(32) }],
    [pdb, { pdbGuid: undefined, actualPdbGuid: guid, candidatePdbGuid: guid }],
    [pdb, { pdbAge: undefined, actualPdbAge: 1, candidatePdbAge: 1 }],
    [pdb, { pdbAge: 0 }],
    [renamed, { pdbName: undefined, pdbGuid: undefined, pdbAge: undefined }]
  ] as const) {
    s.modules = [{ ...original, ...patch }]
    const reply = await manager.includePdb(s, name, signal)
    assert.deepEqual(roots, [[]])
    assert.deepEqual(s.roots, [])
    assert.equal(s.epoch, 1)
    assert.equal(reply.ok, false)
    assert.match(reply.detail, /添加目录/)
    assert.equal(reply.ref, file.evidence.at(-1)!.id)
    assert.equal(file.evidence.at(-1)?.coverage, 'failed')
    assert.ok(journal.raw(reply.ref))
  }
})

test('匹配预期文件名仍要验证私有 PDB 内容，冲突或坏文件不会切换环境', async t => {
  const { s, file, manager, signal, pdb, roots } = await setup(t)
  const m = s.modules[0]!
  for (const patch of [{ pdbGuid: 'E'.repeat(32) }, { pdbAge: 2 }, {}]) {
    if (!Object.keys(patch).length) await writeFile(pdb, Buffer.alloc(100))
    s.modules = [{ ...m, ...patch }]
    const reply = await manager.includePdb(s, pdb, signal)
    assert.equal(reply.ok, false)
    assert.equal(reply.ref, s.symbols.at(-1)?.ref)
    assert.equal(file.evidence.at(-1)?.coverage, 'failed')
    assert.deepEqual(roots, [[]])
    assert.deepEqual(s.roots, [])
  }
})

test('预期 PDB 名称可以与模块名不同，核验通过后只引入直接父目录并核实实际命中路径', async t => {
  const { s, file, manager, journal, signal, pdb, folder, roots } = await setup(t)
  const reply = await manager.includePdb(s, pdb, signal)
  assert.equal(reply.ok, true)
  assert.equal(reply.coverage, 'complete')
  assert.match(reply.detail, /已加载所选/)
  assert.deepEqual(roots, [[], [folder]])
  assert.equal(s.epoch, 2)
  assert.equal(s.modules[0]?.actualPdbAge, 1)
  assert.ok(s.symbols.some(x => x.status.includes('标识一致')))
  const receipt = journal.raw(reply.ref)
  assert.ok(receipt.includes(s.symbols[0]!.ref))
  assert.ok(receipt.includes(s.moduleRefs.m0!))
  assert.equal(file.evidence.at(-1)?.id, reply.ref)
  assert.equal(s.publicSymbols, false)
})

test('核验通过也不能用候选路径、另一副本或实际身份冲突宣称所选 PDB 已加载', async t => {
  for (const kind of ['unused', 'other', 'conflict']) {
    const { s, file, manager, signal, pdb, folder, outcome } = await setup(t)
    if (kind === 'unused') outcome.loaded = ''
    if (kind === 'other') outcome.loaded = join(folder, 'other', candidate)
    if (kind === 'conflict') outcome.actualGuid = 'D'.repeat(32)
    const reply = await manager.includePdb(s, pdb, signal)
    assert.equal(reply.ok, false)
    assert.equal(reply.coverage, 'partial')
    assert.doesNotMatch(reply.detail, /已加载所选/)
    assert.match(reply.detail, kind === 'other' ? /其他/ : /未确认/)
    assert.equal(file.evidence.at(-1)?.id, reply.ref)
    assert.deepEqual(s.roots, [folder])
  }
})

test('两个模块预期相同文件名时分别核对身份，不能把一处命中推广到所有同名目标', async t => {
  for (const shared of [false, true]) {
    const { manager, file, s, signal, pdb } = await setup(t, shared ? guid : 'E'.repeat(32))
    const reply = await manager.includePdb(s, pdb, signal)
    assert.equal(reply.ok, true)
    assert.equal(reply.coverage, shared ? 'complete' : 'partial')
    assert.deepEqual(file.evidence.filter(e => e.op === 'verify').map(e => e.coverage),
      ['complete', shared ? 'complete' : 'failed'])
    assert.equal(file.evidence.filter(e => e.op === 'reload').length, shared ? 2 : 1)
    assert.equal(s.modules[1]?.symbolState, shared ? 'matched' : 'deferred')
  }
})

test('已撤权的历史视图、缺失原件和取消操作均不赋予目录读取权限', async t => {
  const { manager, s, signal, pdb, roots, folder, file } = await setup(t)
  s.symbolSnapshot = { reason: '仅供历史核对', ref: 'E001' }
  const old = await manager.includePdb(s, pdb, signal)
  assert.equal(old.ok, false)
  assert.match(old.detail, /历史/)
  assert.equal(s.symbolSnapshot.ref, 'E001')
  delete s.symbolSnapshot
  const missing = await manager.includePdb(s, join(folder, 'missing', candidate), signal)
  assert.equal(missing.ok, false)
  assert.equal(missing.coverage, 'failed')
  const count = file.evidence.length
  await assert.rejects(manager.includePdb(s, pdb, AbortSignal.abort()), { name: 'AbortError' })
  assert.equal(file.evidence.length, count)
  assert.deepEqual(s.roots, [])
  assert.deepEqual(roots, [[]])
})

test('实读重载失败保留核验记录及原目录范围，回执指向失败原因', async t => {
  const { s, file, manager, signal, pdb, outcome } = await setup(t)
  outcome.fail = true
  const reply = await manager.includePdb(s, pdb, signal)
  assert.equal(reply.ok, false)
  assert.equal(reply.ref, file.evidence.find(e => e.op === 'symbol-rollback')?.id)
  assert.match(reply.detail, /合成重载失败/)
  assert.deepEqual(s.roots, [])
  assert.equal(s.epoch, 1)
  assert.equal(file.evidence.find(e => e.op === 'verify')?.coverage, 'complete')
})

test('桌面单文件入口的失败回执能在本案追溯，没有目标时不尝试读取所选文件', async t => {
  const { file, folder } = await setup(t)
  const vault = new Vault<CaseFile, IndexRow>(':memory:')
  vault.create(file, summary(file))
  const workspace = new Workspace('', vault, new ModelGateway({ directory: '' }), {
    choose: async () => [join(folder, 'unrelated-never-created.pdb')], output: async () => false,
    locate() {}, license: async () => {}, enhance: async () => undefined
  }, () => {})
  t.after(() => workspace.close())
  assert.equal((await workspace.request({ op: 'open', id: file.id })).ok, true)
  const reply = await workspace.request({ op: 'addPdb', sample: 'A' })
  assert.equal(reply.ok, false)
  assert.equal(reply.coverage, 'failed')
  assert.match(reply.detail!, /添加目录/)
  assert.ok(workspace.raw(file.id, reply.ref!))
  assert.deepEqual(workspace.snapshot().file?.samples[0]?.roots, [])
})
