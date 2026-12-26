import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import test, { type TestContext } from 'node:test'
import { fresh, practice } from '../scripts/v2-harness'
import { Investigator } from '../src/main/v2/agent'
import type { EnginePool, Query } from '../src/main/v2/bridge'
import { actionKey, Collector } from '../src/main/v2/collector'
import { inspect } from '../src/main/v2/files'
import { addSample, Journal, newCase, summary } from '../src/main/v2/journal'
import { revise } from '../src/main/v2/judgment'
import { ModelGateway } from '../src/main/v2/models'
import { createExercise } from '../src/main/v2/replay'
import { options } from '../src/main/v2/reasoning'
import { Vault } from '../src/main/v2/vault'
import { Workspace, type Host } from '../src/main/v2/workspace'
import type { AskScope, CaseFile, IndexRow, Target, Turn } from '../src/shared/v2/case'
import type { NativeOpen, NativeThread } from '../src/shared/v2/native'

const goal = '继续检查其他线程'
const ask = (collector: Collector, scope: AskScope = 'A', query = goal) =>
  new Investigator(collector).ask({ scope, method: 'local', strategy: 'D3', goal: query }, fresh())
const ids = (turn: Turn) => turn.steps.flatMap(step => step.action?.threadId ?? [])
const tid = (n: number, state = 5): NativeThread => ({
  id: 't' + n, address: '0x' + (0x1000 + n * 0x100).toString(16), current: n === 0, state
})
const stack = (sample: Target, threadId: string) => ({ sample, op: 'stack' as const, threadId })

// 用回放已有的 t1 / t2 验证可读栈。前面追加的同状态编号没有相应回放，真实采集器会记为失败。
async function crowded(samples: Target[]) {
  const ctx = await practice()
  for (const sample of samples) {
    await ctx.collector.run({ sample, op: 'threads' }, '枚举', fresh())
    const s = ctx.file.samples.find(row => row.id === sample)!
    const list = s.threads!.value
    list.threads.splice(1, 0, ...Array.from({ length: 12 }, (_, i) => tid(i + 3)))
    list.total = list.threads.length
    for (const t of list.threads) s.threadRefs![t.id] = s.threads!.ref
  }
  return ctx
}

test('12 个同优先级缺页栈不再挤占下一轮，重开案件继续到有三帧的 t1', async () => {
  const { collector, file } = await crowded(['B'])
  const first = await ask(collector, 'B')
  assert.deepEqual(ids(first), ['t3','t4','t5','t6','t7','t8','t9','t10'])
  assert.match(first.answer, /还有 6 个已枚举线程可继续取栈/)
  const resumed = new Collector(new Journal(structuredClone(file)))
  const second = await ask(resumed, 'B')
  assert.deepEqual(ids(second), ['t11','t12','t13','t14','t1','t2'])
  const s = resumed.file.samples[1]!
  assert.equal(s.stacks.find(st => st.value.threadId === 't1')?.value.frames.length, 3)
  const failed = resumed.file.evidence.filter(e => e.target === 'B' && e.op === 'stack' && e.coverage === 'failed')
  assert.equal(failed.length, 12)
  assert.equal(s.actions[actionKey(stack('B','t3'))], undefined)
  const done = await ask(resumed, 'B')
  assert.equal(done.actions, 0)
  assert.match(done.answer, /12 .*未取得/)
  assert(done.refs.includes(failed.at(-1)!.id))
  const retry = await resumed.run(stack('B','t3'), '手动重查', fresh(), true)
  assert.equal(retry.source, 'replay')
  assert.notEqual(retry.refs[0], failed[0]!.id)
  assert.equal((await ask(resumed, 'B')).actions, 0)
})

test('已跳过的失败线程仍能通过桌面的 tool 路由发起显式复查并追溯新旧原始结果', async t => {
  const vault = new Vault<CaseFile, IndexRow>(':memory:')
  const file = createExercise('partial')
  vault.create(file, summary(file))
  const journal = new Journal(file, vault)
  const collector = new Collector(journal)
  await collector.initial(file.samples, fresh())
  await collector.run({sample:'B',op:'threads'}, '枚举', fresh())
  const s = file.samples[1]!
  s.threads!.value.threads.push(tid(3))
  s.threads!.value.total++
  s.threadRefs!.t3 = s.threads!.ref
  const action = stack('B','t3')
  const prior = await collector.run(action, '首次调用', fresh())
  journal.save()
  const denied = (): never => assert.fail('手动复查不应访问环境')
  const host: Host = { choose: denied, output: denied, locate: denied, license: denied, enhance: denied }
  const workspace = new Workspace('', vault, new ModelGateway({directory:''}), host, () => {})
  t.after(() => workspace.close())
  assert.ok((await workspace.request({op:'open',id:file.id})).ok)
  const restored = workspace.snapshot().file!
  assert(!options(restored,'B',goal).some(o => o.action.threadId === 't3'))
  const response = await workspace.request({op:'tool',action})
  assert.equal(response.coverage, 'failed')
  assert.ok(response.ref && response.ref !== prior.refs[0])
  for (const ref of [prior.refs[0]!, response.ref]) {
    const raw = JSON.parse(workspace.raw(file.id,ref))
    assert.equal(raw.command.threadId, 't3')
    assert.equal(raw.response.ok, false)
  }
})

test('不同样本的同号线程不共用失败记录，目录与本地策略轮换，不会由前一份耗尽预算', async () => {
  const { collector, file } = await crowded(['B','C'])
  const paths = () => options(file, 'BC', goal, false).filter(o => o.group === '路径').map(o => o.action)
  assert.deepEqual(paths().slice(0, 4).map(a => a.sample), ['B','C','B','C'])
  await collector.run(stack('B','t3'), '已失败一次', fresh())
  assert.equal(paths()[0]?.sample, 'C')
  assert.equal(paths()[0]?.threadId, 't3')
  const turn = await ask(collector, 'BC')
  assert.deepEqual(turn.steps.map(st => st.sample), ['C','B','C','B','C','B','C','B'])
  assert(!turn.steps.some(st => st.sample === 'B' && st.action?.threadId === 't3'))
  assert.equal(paths()[0]?.sample, 'C')
  const named = await ask(collector, 'BC', '继续检查其他线程中是否有 AsterFlt.sys')
  assert.deepEqual(named.steps.slice(0,4).map(st => st.sample), ['C','B','C','B'])
})

// 在本项目的隔离目录只生成最小文件头。分页、失败、取消均由进程内替身控制。
async function paged(t: TestContext) {
  const root = resolve('.tmp')
  await mkdir(root, { recursive: true })
  const dir = await mkdtemp(join(root, 'v2-thread-progress-'))
  t.after(async () => {
    assert.equal(dirname(dir), root)
    await rm(dir, { recursive: true, force: true })
  })
  const path = join(dir, 'generated.dmp')
  const bytes = Buffer.alloc(104)
  bytes.write('PAGEDU64')
  bytes.writeUInt32LE(0x8664, 0x30)
  await writeFile(path, bytes)
  const file = newCase('合成线程分页')
  const s = addSample(file, await inspect(path))
  const journal = new Journal(file)
  const value: NativeOpen = { architecture: 'x64', code: 0x133, args: ['0x0','0x1','0x2','0x3'],
    build: 26100, processors: 1, dumpClass: 'Kernel', symbolPath: '', loaded: 0, unloaded: 0 }
  const ref = journal.add('A', { op: 'open', source: 'dbgeng', title: '合成', detail: '', coverage: 'complete' }, value).id
  s.open = { ref, value }
  s.status = 'ready'
  s.moduleCoverage = 'complete'
  revise(file, '合成初查')
  const state = { instance: 'one', reopen: false, pages: [[tid(0)], [tid(1)]],
    failPage: -1, emptyStack: false, complete: false, cancel: undefined as AbortController | undefined }
  const calls: Query[] = []
  const result = (op: string, data: unknown, complete = true) =>
    ({ id: 'synthetic', op, ok: true, complete, data, elapsedMs: 1, output: '' })
  const engine = {
    get instance() { return state.instance },
    async run(q: Query) {
      calls.push(q)
      if (state.cancel) {
        state.cancel.abort()
        state.cancel.signal.throwIfAborted()
      }
      if (q.op === 'threads') {
        const offset = Number(q.offset)
        if (state.failPage === offset) return { ...result(q.op, {}, false), ok: false, reason: '合成缺页' }
        const threads = state.pages[offset ? 1 : 0]!
        const total = state.pages.flat().length
        const end = offset + threads.length
        return result('threads', { scope: total ? 'process_list' : 'unavailable', offset, total,
          nextOffset: end < total ? end : null, threads }, state.complete)
      }
      if (q.op !== 'stack') throw new Error('未知合成动作')
      if (q.threadId !== 't1' && !state.emptyStack) return { ...result(q.op, {}, false), ok: false, reason: '合成无栈' }
      const frames = state.emptyStack ? [] : [{ index: 0, ip: '0x100', mapping: 'missing', stack: '0x1000', returnAddress: '0x0' }]
      return result('stack', { threadId: q.threadId, frames, contextRestored: true, truncated: !state.complete }, state.complete)
    }
  }
  const pool = { async open() {
    const opened = state.reopen ? result('open', value) : undefined
    state.reopen = false
    return { engine, opened }
  }, close() {} } as unknown as EnginePool
  return { file, s, state, calls, collector: new Collector(journal, { pool }) }
}

test('失败的续页不反复占用问答，留住前页和失败索引，手动复查同一边界成功后继续取栈', async t => {
  const { s, file, state, collector } = await paged(t)
  state.failPage = 1
  const first = await ask(collector)
  assert.equal(first.actions, 2)
  assert.equal(s.threads!.value.nextOffset, 1)
  assert.equal(s.threads!.value.threads.length, 1)
  const failed = file.evidence.at(-1)!
  assert.equal(failed.coverage, 'failed')
  const second = await ask(collector)
  assert.equal(second.actions, 0)
  assert(second.refs.includes(failed.id))
  assert.match(second.answer, /手动重试/)
  state.failPage = -1
  await collector.run({ sample: 'A', op: 'threads', offset: 1 }, '手动重试', fresh(), true)
  assert.deepEqual(ids(await ask(collector)), ['t1'])
  assert.equal(s.threads!.value.nextOffset, null)
  assert.equal(s.stacks.at(-1)!.value.frames.length, 1)
  assert.equal((await ask(collector)).actions, 0)
})

test('首屏大量缺页栈时穿插后续页，部分页面和单帧栈仍可提供证据', async t => {
  const { s, state, collector, calls } = await paged(t)
  state.pages[0] = [tid(0), ...Array.from({ length:63 }, (_, i) => tid(i+3, 2))]
  const turn = await ask(collector)
  assert.ok(turn.actions <= 8)
  assert.deepEqual(calls.filter(q => q.op === 'threads').map(q => q.offset), ['0','64'])
  assert.ok(ids(turn).includes('t1'))
  assert.equal(s.threads!.value.threads.length, 65)
  assert.equal(s.stacks.at(-1)!.value.frames.length, 1)
})

test('多份样本连续缺页时，轮到未读线程页仍可继续，翻页和取栈都受每轮 8 项上限约束', async t => {
  const { file, s, state, collector } = await paged(t)
  state.pages[0] = [tid(0), ...Array.from({ length:63 }, (_, i) => tid(i+3, 2))]
  const path = join(dirname(s.file.path), 'second.dmp')
  const bytes = Buffer.alloc(108)
  bytes.write('PAGEDU64')
  bytes.writeUInt32LE(0x8664, 0x30)
  await writeFile(path, bytes)
  const b = addSample(file, await inspect(path))
  const ref = collector.journal.add('B', { op:'open', source:'dbgeng', title:'合成', detail:'', coverage:'complete' }, s.open!.value).id
  b.open = { value: structuredClone(s.open!.value), ref }
  b.status = 'ready'
  b.moduleCoverage = 'complete'
  revise(file, '独立的另一份合成清单')
  const turn = await ask(collector, 'AB')
  assert.equal(turn.actions, 8, turn.stop)
  assert.deepEqual(turn.steps.filter(st => st.action?.offset === 64).map(st => st.sample), ['A','B'])
  const next = await ask(collector, 'AB')
  assert.deepEqual(next.steps.slice(0, 2).map(st => [st.sample, st.action?.threadId]), [['A','t1'],['B','t1']])
})

test('失败首屏可显式重试，取消不阻止下轮自动读取', async t => {
  const { state, collector, file } = await paged(t)
  state.failPage = 0
  const first = await ask(collector)
  assert.equal(first.actions, 1)
  const second = await ask(collector)
  assert.equal(second.actions, 0)
  assert(second.refs.includes(first.steps[0]!.refs[0]!))
  state.failPage = -1
  state.pages = [[tid(0),tid(1)]]
  await collector.run({ sample: 'A', op: 'threads' }, '手动重试', fresh(), true)
  state.cancel = new AbortController()
  await assert.rejects(collector.run(stack('A','t1'), '取消取栈', state.cancel.signal), /abort/i)
  assert.equal(file.evidence.at(-1)?.coverage, 'cancelled')
  state.cancel = undefined
  assert.deepEqual(ids(await ask(collector)), ['t1'])
})

for (const complete of [true,false]) {
  test('空栈和空线程清单只留尝试记录，同一代不自动复读 · complete=' + complete, async t => {
    const { s, state, collector, file } = await paged(t)
    state.pages = [[]]
    state.complete = complete
    await ask(collector)
    assert.equal(file.evidence.at(-1)!.coverage, 'absent')
    assert.equal(s.actions[actionKey({ sample:'A', op:'threads' })], undefined)
    assert.equal((await ask(collector)).actions, 0)
    const count = file.evidence.length
    const explained = await collector.run({sample:'A',op:'threads'}, '再次解释', fresh())
    assert.equal(explained.source, 'existing')
    assert.deepEqual(explained.refs, [s.threads!.ref])
    assert.equal(file.evidence.length, count)
    assert.equal(s.actions[actionKey({ sample:'A', op:'threads' })], undefined)
    state.pages = [[tid(0),tid(1)]]
    state.emptyStack = true
    await collector.run({sample:'A',op:'threads'}, '重新枚举', fresh(), true)
    assert.deepEqual(ids(await ask(collector)), ['t1'])
    assert.equal(file.evidence.at(-1)!.coverage, 'absent')
    assert.equal(s.stacks.length, 0)
    assert.equal((await ask(collector)).actions, 0)
    state.emptyStack = false
    const retry = await collector.run(stack('A','t1'), '手动重试', fresh(), true)
    assert.equal(retry.source, 'new')
    assert.equal(s.stacks.at(-1)?.value.frames.length, 1)
  })
}

test('同样本线程代次、符号代次变化时，旧页和旧取栈失败不阻塞重新读取', async t => {
  const { s, state, collector, file } = await paged(t)
  state.pages = [[tid(0),tid(1)]]
  state.emptyStack = true
  await ask(collector)
  assert.equal((await ask(collector)).actions, 0)
  s.epoch++
  assert(options(file, 'A', goal).some(o => o.action.threadId === 't1'))
  s.epoch--
  state.instance = 'two'
  state.reopen = true
  state.emptyStack = false
  await collector.run({sample:'A',op:'threads'}, '重开实例重新枚举', fresh(), true)
  assert.deepEqual(ids(await ask(collector)), ['g1:t1'])
  assert.equal(s.stacks.at(-1)?.value.frames.length, 1)
})
