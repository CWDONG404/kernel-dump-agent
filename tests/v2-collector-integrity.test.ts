import { strict as assert } from 'node:assert'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Investigator } from '../src/main/v2/agent'
import type { EnginePool, Query } from '../src/main/v2/bridge'
import { Collector } from '../src/main/v2/collector'
import { inspect } from '../src/main/v2/files'
import { addSample, Journal, newCase } from '../src/main/v2/journal'
import { current } from '../src/shared/v2/case'
import type { NativeModule, NativeModules, NativeOpen } from '../src/shared/v2/native'

function moduleAt(index: number): NativeModule {
  const base = 0xfffff80110000000n + BigInt(index) * 0x10000n
  const loaded = index < 3
  const pdbGuid = String(index + 1).repeat(32)
  return {
    id: 'm' + index, index, name: index ? 'Driver' + index + '.sys' : 'ntoskrnl.exe',
    base: '0x' + base.toString(16), end: '0x' + (base + 0x10000n).toString(16),
    loaded, size: 0x10000, timestamp: 100 + index, checksum: index + 9,
    symbolType: loaded ? 'pdb' : 'none', symbolState: loaded ? 'matched' : 'unloaded',
    attempted: loaded, pdbGuid, pdbAge: 1, actualPdbGuid: pdbGuid, actualPdbAge: 1
  }
}

// 只用合成的文件标记和进程内回复，覆盖不能依靠真实引擎稳定产生的断页、身份突变和复核失败。
async function prepare(t: TestContext, change?: (page: NativeModules) => void) {
  const root = resolve('.tmp')
  await mkdir(root, { recursive: true })
  const dir = await mkdtemp(join(root, 'v2-module-test-'))
  t.after(async () => {
    assert.equal(dirname(dir), root)
    await rm(dir, { recursive: true, force: true })
  })
  const path = join(dir, 'generated.dmp')
  const header = Buffer.alloc(104)
  header.write('PAGEDU64')
  header.writeUInt32LE(0x8664, 0x30)
  await writeFile(path, header)
  const file = newCase('合成分页与恢复测试')
  const sample = addSample(file, await inspect(path))
  const journal = new Journal(file)
  const original: NativeOpen = {
    architecture: 'x64', code: 0x9f, args: ['0x3', '0x1', '0x2', '0xdada'],
    build: 26100, processors: 1, dumpClass: 'Kernel', symbolPath: '', loaded: 3, unloaded: 1
  }
  const state = { open: true, instance: 'old', deferred: false, drift: false, differentCount: false,
    changedPdb: false, otherField: false, delayedSymbol: false, cancelRefresh: false }
  const control = new AbortController()
  const calls: Query[] = []
  const result = (op: string, data: unknown, complete = true) =>
    ({ id: 'synthetic', op, ok: true, complete, data, elapsedMs: 2, output: '', reason: complete ? undefined : '部分记录' })
  const engine = {
    get instance() { return state.instance },
    async run(q: Query) {
      calls.push(q)
      switch (q.op) {
        case 'modules': {
          const selected = q.moduleId && moduleAt(Number(q.moduleId.slice(1)))
          if (selected && state.cancelRefresh) {
            control.abort()
            control.signal.throwIfAborted()
          }
          if (selected && state.drift) selected.timestamp++
          if (selected && state.deferred) selected.symbolState = 'deferred'
          const tail = q.offset === '2'
          const page: NativeModules = {
            offset: tail ? 2 : 0, nextOffset: selected || tail ? null : 2,
            total: selected ? 1 : 4, loaded: 3, unloaded: 1, missing: [],
            modules: selected ? [selected] : (tail ? [2, 3] : [0, 1]).map(moduleAt)
          }
          if (tail) change?.(page)
          return result(q.op, page, !page.missing.length)
        }
        case 'reload': {
          state.deferred = false
          const module = moduleAt(Number(q.moduleId.slice(1)))
          if (state.changedPdb) module.pdbGuid = 'D'.repeat(32)
          return result(q.op, { module, symbolPath: '' })
        }
        case 'power':
          return result(q.op, { subtype: 3, triageVerified: true, irp: '0xdada', requestThread: '0x3333',
            threadId: 't0', layers: [], devices: [] })
        case 'stack':
          return result(q.op, {
            threadId: q.threadId, contextRestored: true, truncated: false,
            frames: [0, 1].map(index => ({ index, stack: '0xfffff8010000' + index + '000',
              ip: moduleAt(index).base, moduleId: 'm' + index, mapping: 'unique', returnAddress: '0x1',
              symbol: state.delayedSymbol && index ? 'Driver1!example' : undefined }))
          }, false)
        case 'threads':
          return result(q.op, { scope: 'current_only', threads: [
            { id: 't0', address: '0x3333', current: true }
          ], offset: 0, total: 1, nextOffset: null })
        case 'lookup':
          return result(q.op, { moduleId: q.moduleId, name: q.name, field: state.otherField ? 'Other' : q.field,
            kind: q.kind, offset: 8, size: 8 })
        default:
          throw Error('未知命令')
      }
    }
  }
  const pool = {
    async open() {
      const opened = state.open ? result('open', { ...original, loaded: state.differentCount ? 4 : 3 }) : undefined
      state.open = false
      return { engine, opened }
    },
    close() {}
  } as unknown as EnginePool
  const collector = new Collector(journal, { pool })
  const signal = control.signal
  await collector.initial(file.samples, signal)
  const reopen = () => {
    calls.length = 0
    state.instance = 'fresh'
    state.open = true
    state.deferred = true
  }
  return { file, sample, calls, state, collector, signal, reopen, journal }
}

test('模块覆盖按实际清单计算，PDB 异常不等于模块缺失，部分栈可从摘要回溯', async t => {
  const { file, sample } = await prepare(t, page => { page.modules[0]!.symbolState = 'error' })
  assert.equal(sample.moduleCoverage, 'complete')
  assert.equal(sample.modules.length, 4)
  assert.equal(sample.modules[2]!.symbolState, 'error')
  assert.equal(sample.modules[3]!.loaded, false)
  const stack = file.evidence.find(e => e.purpose?.includes('请求关联线程'))!
  assert.equal(stack.coverage, 'partial')
  const finding = current(file)!.findings[0]!
  assert(finding.refs.includes(stack.id))
  assert(finding.gaps.some(g => g.includes('调用栈未完整核实')))
})

test('显式缺失保留同页其他模块，覆盖状态为部分', async t => {
  const { sample } = await prepare(t, page => { page.modules.shift(); page.missing = [2] })
  assert.equal(sample.moduleCoverage, 'partial')
  assert.deepEqual(sample.modules.map(m => m.id), ['m0', 'm1', 'm3'])
  assert.equal(sample.moduleCount, 4)
  assert.equal(sample.moduleRefs.m2, undefined)
})

const malformed: [string, (p: NativeModules) => void][] = [
  ['总数漂移', p => { p.total = 3 }],
  ['加载与卸载数量互换', p => { p.loaded = 2; p.unloaded = 2 }],
  ['静默漏项', p => { p.modules.pop() }],
  ['重复索引', p => { p.modules[1] = moduleAt(2) }],
  ['缺失声明覆盖已读模块', p => { p.modules.pop(); p.missing = [2] }],
  ['回退到上一页', p => { p.offset = 0 }],
  ['虚假后续页', p => { p.nextOffset = 4 }],
  ['标识与索引不一致', p => { p.modules[1]!.id = 'm9' }],
  ['卸载项被误记为已加载', p => { p.modules[1]!.loaded = true }],
  ['结束地址不符', p => { p.modules[1]!.end = '0x123' }]
]
for (const [name, change] of malformed) {
  test('拒绝异常模块页并保留原文及上一页 · ' + name, async t => {
    const { file, sample, journal } = await prepare(t, change)
    assert.equal(sample.moduleCoverage, 'partial')
    assert.deepEqual(sample.modules.map(m => m.id), ['m0', 'm1'])
    assert.deepEqual(Object.keys(sample.moduleRefs), ['m0', 'm1'])
    const pages = file.evidence.filter(e => e.op === 'modules')
    assert.deepEqual(pages.map(e => e.coverage), ['complete', 'failed'])
    const raw = JSON.parse(journal.raw(pages[1]!.id))
    assert.equal(raw.command.offset, '2')
    assert.equal(raw.response.ok, true)
  })
}

test('重开后只为线程查询恢复内核 PDB，两条维护记录不进入主动操作预算', async t => {
  const { file, sample, collector, calls, signal, reopen } = await prepare(t)
  const prior = { ...sample.moduleRefs }
  const count = file.evidence.length
  reopen()
  const turn = await new Investigator(collector).ask({
    scope: 'A', method: 'local', strategy: 'D3', goal: '检查相关线程'
  }, signal)
  assert.equal(turn.actions, 1)
  assert.deepEqual(turn.steps.map(step => step.action?.op), ['threads'])
  assert.deepEqual(calls, [{ op: 'modules', moduleId: 'm0' }, { op: 'reload', moduleId: 'm0' },
    { op: 'threads', offset: '0', limit: '64' }])
  assert.deepEqual(file.evidence.slice(count).map(e => e.op), ['reopen', 'session-module', 'session-reload', 'threads'])
  assert.deepEqual(turn.steps[0]!.refs, [file.evidence.at(-1)!.id])
  assert.equal(sample.moduleRefs.m1, prior.m1)
  assert.equal(sample.moduleRefs.m2, prior.m2)
  assert.notEqual(sample.moduleRefs.m0, prior.m0)
  assert.equal(sample.power?.value.threadId, 'g1:t0')
})

test('新实例已匹配时免重载，核对指定模块，导出表无需 PDB', async t => {
  const { collector, calls, signal, reopen, state } = await prepare(t)
  reopen()
  state.deferred = false
  await collector.run({ op: 'lookup', sample: 'A', kind: 'type', moduleId: 'm1', name: 'Info' }, '类型核验', signal)
  await collector.run({ op: 'lookup', sample: 'A', kind: 'export', moduleId: 'm2', name: 'Export' }, '导出核验', signal)
  assert.deepEqual(calls.map(c => c.op), ['modules', 'lookup', 'lookup'])
  assert.deepEqual(calls[0], { op: 'modules', moduleId: 'm1' })
})

test('重开模块身份发生变化，阻止重载和后续类型查询，不替换旧证据', async t => {
  const { sample, file, collector, calls, signal, reopen, state } = await prepare(t)
  const original = structuredClone(sample.modules)
  reopen()
  state.drift = true
  const step = await collector.run({ op: 'lookup', sample: 'A', kind: 'type', moduleId: 'm1', name: 'Info' }, '查询', signal)
  assert.deepEqual(calls, [{ op: 'modules', moduleId: 'm1' }])
  assert.equal(sample.lookups.length, 0)
  assert.deepEqual(sample.modules, original)
  assert.equal(file.evidence.at(-2)?.coverage, 'failed')
  assert.equal(file.evidence.at(-2)?.replaces, undefined)
  assert.match(step.outcome, /映像身份/)
})

test('重开时加载数量突变，拒绝沿用并分别留存重开回复和被拦截请求', async t => {
  const { sample, file, collector, calls, signal, reopen, state, journal } = await prepare(t)
  const original = structuredClone(sample.open)
  reopen()
  state.differentCount = true
  await collector.run({ op: 'threads', sample: 'A' }, '线程核验', signal)
  assert.deepEqual(calls, [])
  assert.deepEqual(sample.open, original)
  assert.deepEqual(file.evidence.slice(-2).map(e => [e.op, e.coverage]), [['reopen', 'failed'], ['threads', 'failed']])
  assert.equal(JSON.parse(journal.raw(file.evidence.at(-2)!.id)).response.data.loaded, 4)
})

test('核验与重载之间 PDB 标识发生变化，阻断字段查询', async t => {
  const { sample, file, collector, calls, signal, reopen, state } = await prepare(t)
  reopen()
  state.changedPdb = true
  const step = await collector.run({ op: 'lookup', sample: 'A', kind: 'type', moduleId: 'm1', name: 'Info' }, '查询', signal)
  assert.deepEqual(calls.map(c => c.op), ['modules', 'reload'])
  assert.equal(sample.modules[1]!.symbolState, 'deferred')
  assert.equal(file.evidence.at(-2)?.coverage, 'failed')
  assert.match(step.outcome, /PDB/)
})

test('拒接另一个字段的值，不写入成功列表', async t => {
  const { sample, file, collector, signal, state } = await prepare(t)
  state.otherField = true
  await collector.run({ op: 'lookup', sample: 'A', kind: 'field', moduleId: 'm1', name: 'Info', field: 'Data' }, '查询', signal)
  assert.equal(sample.lookups.length, 0)
  assert.equal(file.evidence.at(-1)?.coverage, 'failed')
})

for (const abort of [true, false]) {
  test('追加栈触发延迟符号复核，保留栈的原始结果 · ' + (abort ? '复核中断' : '复核成功'), async t => {
    const { sample, file, collector, calls, signal, state } = await prepare(t)
    const count = file.evidence.length
    calls.length = 0
    sample.modules[1]!.symbolState = 'deferred'
    state.delayedSymbol = true
    state.cancelRefresh = abort
    const pending = collector.run({ op: 'stack', sample: 'A' }, '重新展开', signal, true)
    if (abort) await assert.rejects(pending, { name: 'AbortError' })
    else assert.deepEqual((await pending).refs, [file.evidence[count]!.id])
    assert.deepEqual(calls.map(c => c.op), ['stack', 'modules'])
    assert.deepEqual(file.evidence.slice(count).map(e => [e.op, e.coverage]),
      [['stack', 'partial'], ['symbol-refresh', abort ? 'cancelled' : 'complete']])
    assert.equal(sample.modules[1]!.symbolState, abort ? 'deferred' : 'matched')
    assert.equal(sample.stacks.at(-1)!.ref, file.evidence[count]!.id)
  })
}
