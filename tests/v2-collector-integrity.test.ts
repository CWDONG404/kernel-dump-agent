import { strict as assert } from 'node:assert'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Investigator } from '../src/main/v2/agent'
import type { EnginePool, Query } from '../src/main/v2/bridge'
import { actionKey, Collector } from '../src/main/v2/collector'
import { inspect } from '../src/main/v2/files'
import { addSample, Journal, newCase } from '../src/main/v2/journal'
import { interpret } from '../src/main/v2/reasoning'
import { checkModelFacts } from '../src/main/v2/model-facts'
import { buildGraph } from '../src/shared/v2/graph'
import { SymbolManagement } from '../src/main/v2/symbol-management'
import { current, type Turn } from '../src/shared/v2/case'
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
    changedPdb: false, otherField: false, delayedSymbol: false, cancelRefresh: false, empty: false }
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
            threadId: 't0', layers: [], devices: [],
            ...(q.detail === 'operation' ? { detailed: true, currentLocation: 1, stackCount: 1,
              layers: [{ index: 1, current: true, moduleId: 'm1', module: 'Driver1.sys', device: '0x1212',
                driverStart: moduleAt(1).base, major: 0x16, minor: 2, powerStateType: 'device', targetState: 4, completionMapping: 'unique',
                completionModuleId: 'm2', completionRoutine: moduleAt(2).base }] } : {}) })
        case 'stack':
          return result(q.op, {
            threadId: q.threadId, contextRestored: true, truncated: false,
            frames: state.empty ? [] : [0, 1].map(index => ({ index, stack: '0xfffff8010000' + index + '000',
              ip: moduleAt(index).base, moduleId: 'm' + index, mapping: 'unique', returnAddress: '0x1',
              symbol: state.delayedSymbol && index ? 'Driver1!example' : undefined }))
          }, false)
        case 'threads':
          if (state.empty) return result(q.op, { scope: 'unavailable', threads: [], offset: 0, total: 0, nextOffset: null }, false)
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

test('强制复查 power 沿用已核验细项，旧记录须用双索引证明操作类型', async t => {
  const { file, sample, collector, calls, signal } = await prepare(t)
  const first = await collector.run({ sample: 'A', op: 'powerDetails' }, '查请求', signal)
  const next = await collector.run({ sample: 'A', op: 'power' }, '保留详查复读', signal, true)
  const ref = sample.power!.ref
  assert.notEqual(first.refs[0], ref)
  assert.deepEqual(next.refs, [ref])
  assert.equal(file.evidence.find(e => e.id === ref)?.op, 'power')
  assert.equal(calls.filter(q => q.op === 'power' && q.detail === 'operation').length, 2)
  const restored = structuredClone(file)
  // 模拟没有实参标记的旧案件，直接动作名无法区分普通复读和保留细项的复读。
  restored.evidence = restored.evidence.map(e => e.id === ref ? { ...e, queryDetail: undefined } : e)
  const s = restored.samples[0]!
  const key = actionKey({ sample: 'A', op: 'powerDetails' })
  assert.equal(s.actions[key], ref)
  assert.equal(s.actions[actionKey({ sample: 'A', op: 'power' })], ref)
  const turn = { scope: 'A', modelRefs: [ref], modelNote: 'A 请求目标为 D0。' } as Turn
  const checks = () => checkModelFacts(restored, turn, new Set([ref]))
  const graph = () => buildGraph(restored, 'A', 'detail')
  assert.equal(checks()[0]?.observation, '请求目标 D3')
  assert.equal(checks()[0]?.mismatch, true)
  assert(graph().edges.some(e => e.label === '回调地址落在' && e.refs.includes(ref)))
  s.actions[key] = first.refs[0]!
  assert.deepEqual(checks(), [])
  assert(!graph().edges.some(e => e.label === '回调地址落在'))
  assert(graph().nodes.some(n => n.kind === 'irp' && !n.title.includes('D3')))
})

test('二次重开撤销临时线程编号与动作复用，强制复读已取得的电源现场仍有直接凭据', async t => {
  const { file, sample, collector, signal, reopen, journal, state } = await prepare(t)
  const base = sample.power!.ref
  const first = await collector.run({ sample: 'A', op: 'powerDetails' }, '追加电源细项', signal)
  reopen()
  await collector.run({ sample: 'A', op: 'power' }, '强制复查', signal, true)
  const ref = sample.power!.ref
  const raw = journal.raw(ref)
  assert.ok(sample.power!.value.threadId)
  assert.equal(JSON.parse(raw).command.detail, 'operation')
  reopen()
  state.instance = 'next'
  const step = await collector.run({ sample: 'A', op: 'module', moduleId: 'm0' }, '独立核对内核模块', signal, true)
  assert.equal(step.source, 'new')
  assert.equal(sample.power!.value.threadId, undefined)
  for (const op of ['power', 'powerDetails'] as const) assert.equal(sample.actions[actionKey({ sample: 'A', op })], undefined)
  assert.equal(sample.power!.ref, ref)
  assert.equal(journal.raw(ref), raw)
  const restored = structuredClone(file)
  const graph = buildGraph(restored, 'A', 'detail')
  assert(graph.edges.some(e => e.label === '回调地址落在' && e.refs.includes(ref)))
  assert(graph.nodes.some(n => n.kind === 'irp' && n.title.includes('D3')))
  const turn = { scope: 'A', modelRefs: [ref], modelNote: 'A 请求目标为 D0。' } as Turn
  assert.equal(checkModelFacts(restored, turn, new Set([ref]))[0]?.mismatch, true)
  for (const id of [base, first.refs[0], ref]) {
    const row = restored.evidence.find(e => e.id === id)!
    assert.equal(row.queryDetail, JSON.parse(journal.raw(row.id)).command.detail ?? 'basic')
  }
})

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

test('新符号目录重载被拒绝，保留原版模块、现场和人工记录，候选原文可查但不替换成功记录',async t=>{
  const {file,sample,state,collector,reopen,signal,journal}=await prepare(t)
  const manual=journal.add(sample.id,{op:'manual',title:'人工描述',detail:'合成记录',source:'manual',coverage:'complete'},'合成')
  sample.waits={ref:manual.id,value:{state:'unknown',phase:'演练',basis:'合成',origin:'manual'}}
  const before=structuredClone(sample),judgment=current(file),start=file.evidence.length
  const management=new SymbolManagement(collector,dirname(sample.file.path),async()=>false,()=>{})
  reopen()
  state.changedPdb=true
  await assert.rejects(management.configure(sample,[dirname(sample.file.path)],signal,'添加符号目录'),/PDB.*已保留/)
  assert.deepEqual(sample,before)
  assert.equal(current(file),judgment)
  const failed=file.evidence.slice(start)
  assert.equal(failed.at(-1)?.op,'symbol-rollback')
  assert.ok(failed.every(e=>!e.replaces&&e.epoch===before.epoch))
  const rejected=failed.find(e=>e.op==='symbol-attempt-reload')!
  assert.equal(rejected.coverage,'failed')
  assert.equal(JSON.parse(journal.raw(rejected.id)).response.data.module.pdbGuid,'D'.repeat(32))
  assert.equal(file.samples[0],sample)
  state.changedPdb=false
  reopen()
  await management.configure(sample,[dirname(sample.file.path)],signal,'重新加入目录')
  assert.equal(sample.epoch,before.epoch+1)
  assert.deepEqual(sample.roots,[dirname(sample.file.path)])
  assert.equal(sample.waits?.ref,manual.id)
  assert.notEqual(sample.open?.ref,before.open?.ref)
  assert.equal(current(file)!.version,judgment!.version+1)
  assert.ok(file.evidence.filter(e=>e.epoch===sample.epoch).every(e=>!e.op.startsWith('symbol-attempt-')))
  assert.equal(JSON.parse(journal.raw(sample.open!.ref)).response.op,'open')
})

test('撤回私有与缓存权限在取消和失败时仍然生效，历史只读，成功重建后解除锁定',async t=>{
  const {file,sample,collector,reopen,signal,calls,journal}=await prepare(t)
  const dir=dirname(sample.file.path)
  const missing=join(dir,'仅测试未创建的失效目录')
  const view=sample.stacks,epoch=sample.epoch
  sample.roots=[dir,missing]
  sample.publicRoots=[dir]
  sample.publicSymbols=true
  const management=new SymbolManagement(collector,dir,async()=>false,()=>{})
  await assert.rejects(management.configure(sample,[missing],AbortSignal.abort(),'移除目录'),{name:'AbortError'})
  assert.deepEqual(sample.roots,[missing])
  assert.equal(sample.publicSymbols,true)
  assert.equal(file.evidence.at(-1)?.coverage,'cancelled')
  await assert.rejects(management.configure(sample,sample.roots,signal,'关闭公共缓存',[],
    {publicSymbols:false,publicRoots:sample.publicRoots}),/授权已撤回/)
  assert.equal(sample.publicSymbols,false)
  assert.deepEqual(sample.roots,[missing])
  assert.equal(sample.epoch,epoch)
  assert.equal(sample.stacks,view)
  assert.equal(sample.symbolSnapshot?.ref,file.evidence.at(-1)!.id)
  assert.match(journal.raw(sample.symbolSnapshot!.ref),/关闭公共缓存/)
  const count=calls.length
  await assert.rejects(collector.run({op:'stack',sample:sample.id},'旧线程查询',signal,true),/授权已撤回/)
  assert.equal(calls.length,count)
  reopen()
  await management.configure(sample,[],signal,'按保留权限恢复')
  assert.equal(sample.epoch,epoch+1)
  assert.equal(sample.symbolSnapshot,undefined)
  assert.deepEqual(sample.roots,[])
  assert.equal(sample.publicSymbols,false)
  assert.equal(sample.open!.value.symbolPath,'')
  await collector.run({op:'stack',sample:sample.id},'新线程查询',signal,true)
})

test('按 UTF-8 预检私有和公共目录的合计长度，不在失败前尝试访问拟添加的路径',async t=>{
  const {sample,collector,calls,signal}=await prepare(t)
  const dir=dirname(sample.file.path)
  const management=new SymbolManagement(collector,dir,async()=>false,()=>{})
  const paths=Array.from({length:20},(_,i)=>join(dir,'中文'.repeat(130)+i))
  const before=structuredClone(sample),count=calls.length
  assert.ok(paths.join(';').length<16384)
  assert.ok(Buffer.byteLength(paths.join(';'))>16384)
  await assert.rejects(management.configure(sample,paths,signal,'超限'),/16 KiB/)
  await assert.rejects(management.configure(sample,paths.slice(0,19),signal,'公共缓存致超限',[],
    {publicSymbols:true,publicRoots:paths.slice(19)}),/16 KiB/)
  await assert.rejects(management.configure(sample,[...paths,dir],signal,'条目上限'),/20 个/)
  assert.equal(calls.length,count)
  assert.deepEqual(sample,before)
})

test('提交候选符号视图时本地写入失败，撤回本次视图与判断版本，仍保留原始尝试',async t=>{
  const {file,sample,collector,reopen,signal,journal}=await prepare(t)
  const before=structuredClone(sample),judgment=current(file)
  reopen()
  const save=journal.save.bind(journal)
  let fail=true
  t.mock.method(journal,'save',()=>{if(fail){fail=false;throw Error('模拟写入中断')}save()})
  await assert.rejects(collector.resymbol(sample,['m0'],signal,'重新验证符号'),/模拟写入中断/)
  assert.deepEqual(sample,before)
  assert.equal(current(file),judgment)
  assert.equal(file.evidence.at(-1)?.op,'symbol-rollback')
  assert.ok(file.evidence.some(e=>e.op==='symbol-attempt-reload'))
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
  const after = interpret(structuredClone(file), { ...turn, goal: '当前符号状态' })
  assert.match(after.answer, /ntoskrnl\.exe · 已匹配/)
  assert.ok(after.refs.includes(sample.moduleRefs.m0!))
  assert.ok(!after.refs.includes(prior.m0!))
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

test('复查时没有可用帧或线程，保留上一次可读记录；显式 current 和默认当前线程共享缓存', async t => {
  const { collector, sample, file, signal, state } = await prepare(t)
  const threads = { sample: 'A', op: 'threads' } as const
  const stack = { sample: 'A', op: 'stack', threadId: 'current' } as const
  await collector.run(threads, '首次枚举', signal)
  const before = structuredClone(sample)
  state.empty = true
  for (const action of [stack, threads]) {
    const empty = await collector.run(action, '未取得记录', signal, true)
    assert.equal(file.evidence.at(-1)?.coverage, 'absent')
    assert.equal(file.evidence.at(-1)?.replaces, undefined)
    const old = await collector.run(action, '复用此前可读数据', signal)
    assert.equal(old.source, 'existing')
    assert.notEqual(old.refs[0], empty.refs[0])
    assert.equal(old.refs[0], action.op === 'threads' ? before.threads!.ref : before.stacks[0]!.ref)
  }
  assert.deepEqual(sample, before)
  state.empty = false
  const again = await collector.run(stack, '再次取栈', signal, true)
  assert.equal(file.evidence.at(-1)?.replaces, before.stacks[0]!.ref)
  assert.equal(file.evidence.at(-1)?.coverage, 'partial')
  assert.equal(sample.actions[actionKey({ sample: 'A', op: 'stack' })], again.refs[0])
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
    assert.equal(sample.actions[actionKey({ sample: 'A', op: 'stack' })], file.evidence[count]!.id)
    if (abort) assert.equal(file.evidence.at(-1)?.replaces, undefined)
  })
}
