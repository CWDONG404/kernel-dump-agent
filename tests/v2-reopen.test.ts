import { strict as assert } from 'node:assert'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { EnginePool, Query } from '../src/main/v2/bridge'
import { actionKey, allowed, Collector } from '../src/main/v2/collector'
import { inspect } from '../src/main/v2/files'
import { addSample, Journal, newCase } from '../src/main/v2/journal'
import { describe } from '../src/main/v2/judgment'
import { options } from '../src/main/v2/reasoning'
import { createExercise } from '../src/main/v2/replay'
import type { Action } from '../src/shared/v2/case'
import type { NativeOpen, NativePower, NativeThreads } from '../src/shared/v2/native'

function reply(op: string, data: unknown) {
  return { id: 'fixture', op, ok: true, data, complete: true, elapsedMs: 1, output: '' }
}

// 真实文件仅用于验证元数据防漂移。整个调查由进程内假引擎回答，不打开真实转储。
async function setup(t: TestContext, subtype: 3 | 4 = 4) {
  const dir = await mkdtemp(join(tmpdir(), 'kda-thread-reopen-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'generated.dmp')
  const header = Buffer.alloc(104)
  header.write('PAGEDU64')
  header.writeUInt32LE(0x8664, 0x30)
  await writeFile(path, header)
  const file = newCase('合成会话切换')
  const s = addSample(file, await inspect(path))
  s.status = 'ready'
  s.moduleCoverage = 'complete'
  const journal = new Journal(file)
  const original: NativeOpen = {
    architecture: 'x64', code: 0x9f, args: ['0x' + subtype, '0x1', '0x0000abab', '0xdada'],
    build: 26100, processors: 1, dumpClass: 'Kernel', symbolPath: '', loaded: 0, unloaded: 0
  }
  const entry = journal.add('A', {
    op: 'open', title: '合成打开', detail: '', source: 'dbgeng', instance: 'old', coverage: 'complete'
  }, original)
  s.open = { ref: entry.id, value: original }
  const state = {
    fresh: false, justOpened: false, malformed: false, wrongStack: false, omitTarget: false, emptyStack: false
  }
  const calls: Query[] = []
  const engine = {
    get instance() { return state.fresh ? 'fresh' : 'old' },
    async run(command: Query) {
      calls.push(command)
      if (command.op === 'power') {
        const power: NativePower = {
          subtype, triageVerified: true, threadId: state.fresh ? 't1' : 't0', layers: [], devices: [],
          ...(subtype === 4 ? { blockedThread: '0xABAB' } : { requestThread: '0xABAB', irp: '0xdada' })
        }
        return reply('power', power)
      }
      if (command.op === 'threads') {
        const offset = Number(command.offset)
        const end = Math.min(offset + 64, 65)
        const threads = Array.from({ length: end - offset }, (_, n) => {
          const i = offset + n
          const current = i === (state.fresh ? 0 : 1)
          const address = current ? '0x3333' : i < 2 && !state.omitTarget ? '0x0000abab' : '0x' + (0x4000 + i).toString(16)
          return { id: 't' + i, current, address }
        })
        if (state.malformed) threads[0]!.id = 't1'
        const page: NativeThreads = { scope: 'process_list', offset, nextOffset: end === 65 ? null : end, total: 65, threads }
        return reply('threads', page)
      }
      if (command.op === 'stack') return reply('stack', {
        threadId: state.wrongStack ? 't8' : command.threadId, truncated: false, contextRestored: true,
        frames: state.emptyStack ? [] : [{ index: 0, ip: '0x100', stack: '0x200', returnAddress: '0x0', mapping: 'missing' }]
      })
      throw new Error('合成引擎没有此动作')
    }
  }
  const pool = {
    async open() {
      const opened = state.justOpened ? reply('open', { ...original }) : undefined
      state.justOpened = false
      return { engine, opened }
    },
    close() {}
  } as unknown as EnginePool
  const collector = new Collector(journal, { pool })
  const { signal } = new AbortController()
  const run = (a: Omit<Action, 'sample'>, force = false) => collector.run({ ...a, sample: 'A' }, '复查', signal, force)
  const reopen = () => { state.fresh = true; state.justOpened = true }
  const action = (a: Omit<Action, 'sample'>) => actionKey({ ...a, sample: 'A' })
  await run({ op: 'power' })
  await run({ op: 'stack' })
  return { s, state, file, calls, journal, run, reopen, action }
}

for (const subtype of [4, 3] as const) {
  test('0x9F / ' + subtype + ' 重开后原 t0 改指当前线程，仅按 ETHREAD 地址重新绑定实际对象', async t => {
    const { s, file, run, calls, journal, reopen, action } = await setup(t, subtype)
    const open = structuredClone(s.open)
    const current = structuredClone(s.stacks[0])
    const powerRef = s.power!.ref
    const rawPower = journal.raw(powerRef)
    const old = await run({ op: 'stack', threadId: 't0' })
    const oldRef = old.refs[0]!
    const oldStack = journal.raw(oldRef)
    const pageBefore = file.evidence.length
    reopen()
    const page = await run({ op: 'threads' })
    assert.equal(file.evidence.length - pageBefore, 2)
    assert.equal(s.threadInstance, 'fresh')
    assert.equal(s.threads?.value.threads[0]?.address, '0x3333')
    assert.equal(s.threads?.value.threads[0]?.id, 'g1:t0')
    assert.equal(s.power?.value.threadId, 'g1:t1')
    assert.equal(s.threadRefs?.['g1:t1'], page.refs[0])
    assert.equal(s.power?.ref, powerRef)
    assert.deepEqual(s.open, open)
    assert.deepEqual(s.stacks, [current])
    assert.equal(journal.raw(powerRef), rawPower)
    assert.equal(journal.raw(oldRef), oldStack)
    assert.equal(s.actions[action({ op: 'stack', threadId: 't0' })], undefined)
    assert.equal(s.actions[action({ op: 'stack' })], current?.ref)
    // 同一批次里的旧动作也绝不能被本会话同名 t0 接受。
    assert.throws(() => allowed(s, { sample: 'A', op: 'stack', threadId: 't0' }, false))
    await run({ op: 'stack', threadId: 'g1:t0' })
    if (subtype === 4) assert(describe(s).gaps.some(x => x.includes('持锁线程栈')))
    const stack = await run({ op: 'stack', threadId: 'g1:t1' })
    if (subtype === 4) assert(!describe(s).gaps.some(x => x.includes('持锁线程栈')))
    assert.equal(s.stacks.at(-1)?.value.threadId, 'g1:t1')
    const raw = JSON.parse(journal.raw(stack.refs[0]!))
    assert.equal(raw.command.threadId, 't1')
    assert.equal(raw.response.data.threadId, 't1')
    assert.deepEqual(calls.at(-1), { op: 'stack', threadId: 't1', limit: '64' })
  })
}

test('空数组即便标记完整也不能确认持锁线程栈或冲掉当前栈，重开后可重新读取同一对象', async t => {
  const { s, file, run, action, state, reopen } = await setup(t)
  const current = structuredClone(s.stacks[0]!)
  state.emptyStack = true
  await run({ op: 'stack' }, true)
  assert.equal(file.evidence.at(-1)?.coverage, 'absent')
  assert.equal(s.actions[action({ op: 'stack' })], current.ref)
  await run({ op: 'stack', threadId: 't0' }, true)
  assert.equal(file.evidence.at(-1)?.coverage, 'absent')
  assert.equal(s.actions[action({ op: 'stack', threadId: 't0' })], undefined)
  assert.deepEqual(s.stacks, [current])
  assert(describe(s).gaps.some(x => x.includes('持锁线程栈')))
  await run({ op: 'threads' })
  assert(!options(file,'A','复查其他线程').some(o => o.action.threadId === 't0'))
  reopen()
  state.emptyStack = false
  await run({ op: 'threads' }, true)
  assert.equal(s.power?.value.threadId, 'g1:t1')
  assert(options(file,'A','复查其他线程').some(o => o.action.threadId === 'g1:t1'))
  await run({ op: 'stack', threadId: 'g1:t1' })
  assert.equal(s.stacks.at(-1)?.value.frames.length, 1)
  assert(!describe(s).gaps.some(x => x.includes('持锁线程栈')))
})

test('重开时直接点旧持锁线程会被阻止，第一页没有对象时不会借用同号线程', async t => {
  const { s, file, state, run, calls, reopen } = await setup(t)
  await run({ op: 'stack', threadId: 't0' })
  const count = calls.length
  reopen()
  const blocked = await run({ op: 'stack', threadId: 't0' }, true)
  assert.equal(calls.length, count)
  assert.equal(file.evidence.at(-1)?.coverage, 'failed')
  assert.equal(file.evidence.at(-1)?.replaces, undefined)
  assert.match(blocked.outcome, /重开/)
  state.omitTarget = true
  await run({ op: 'threads' })
  assert.equal(s.power?.value.threadId, undefined)
  assert(describe(s).gaps.some(x => x.includes('持锁线程栈')))
  assert.deepEqual(calls.slice(count).map(x => x.op), ['threads'])
})

test('中断分页不跨会话发送旧 offset，恢复后可再次从第一页读取并合法续页', async t => {
  const { s, file, run, journal, calls, reopen, action } = await setup(t)
  const prior = await run({ op: 'threads' })
  const original = journal.raw(prior.refs[0]!)
  const count = calls.length
  const before = file.evidence.length
  reopen()
  const stale = await run({ op: 'threads', offset: 64 })
  assert.equal(calls.length, count)
  assert.deepEqual(file.evidence.slice(before).map(x => [x.op, x.coverage]), [
    ['reopen', 'complete'], ['threads', 'failed']
  ])
  assert.match(stale.outcome, /第一页/)
  assert.equal(s.threads, undefined)
  assert.equal(s.threadInstance, undefined)
  assert.equal(s.actions[action({ op: 'threads' })], undefined)
  assert.equal(s.actions[action({ op: 'threads', offset: 64 })], undefined)
  const fresh = options(file, 'A', '复查线程').find(x => x.action.op === 'threads')
  assert(fresh && !fresh.action.offset)
  const page1 = await run(fresh.action)
  const page2 = await run({ op: 'threads', offset: 64 })
  assert.equal(file.samples[0]!.threads?.value.threads.length, 65)
  assert.equal(file.samples[0]!.threads?.value.nextOffset, null)
  assert.equal(s.threadRefs?.['g1:t1'], page1.refs[0])
  assert.equal(s.threadRefs?.['g1:t64'], page2.refs[0])
  assert.equal(journal.raw(prior.refs[0]!), original)
  assert.deepEqual(calls.slice(count), [
    { op: 'threads', offset: '0', limit: '64' }, { op: 'threads', offset: '64', limit: '64' }
  ])
})

test('同一实例异常页只写一条失败证据，保留原始响应和完整的上一页，可恢复续读', async t => {
  const { s, file, journal, run, state } = await setup(t)
  await run({ op: 'threads' })
  const first = structuredClone(s.threads)
  const refs = structuredClone(s.threadRefs)
  const before = file.evidence.length
  state.malformed = true
  const rejected = await run({ op: 'threads', offset: 64 })
  assert.equal(file.evidence.length, before + 1)
  assert.equal(file.evidence.at(-1)?.coverage, 'failed')
  assert.deepEqual(s.threads, first)
  assert.deepEqual(s.threadRefs, refs)
  assert.equal(JSON.parse(journal.raw(rejected.refs[0]!)).response.data.threads[0].id, 't1')
  state.malformed = false
  await run({ op: 'threads', offset: 64 })
  assert.equal(s.threads?.value.threads.length, 65)
})

test('返回其他线程的栈时拒绝挂接，旧栈不被自动替换', async t => {
  const { s, run, state, file } = await setup(t)
  const prior = structuredClone(s.stacks)
  const count = file.evidence.length
  state.wrongStack = true
  await run({ op: 'stack', threadId: 't0' })
  assert.equal(file.evidence.length, count + 1)
  assert.equal(file.evidence.at(-1)?.coverage, 'failed')
  assert.deepEqual(s.stacks, prior)
})

test('显式复查合成当前线程的编号，保留原有 current 栈和两个引用', async () => {
  const file = createExercise('partial')
  const collector = new Collector(new Journal(file))
  const { signal } = new AbortController()
  await collector.initial(file.samples, signal)
  const s = file.samples[0]!
  const old = s.stacks.find(st => st.value.threadId === 'current')!
  await collector.run({ op: 'threads', sample: 'A' }, '枚举', signal)
  const step = await collector.run({ op: 'stack', sample: 'A', threadId: 't0' }, '复查', signal)
  assert.equal(s.stacks.find(st => st.value.threadId === 'current')?.ref, old.ref)
  assert.equal(s.stacks.find(st => st.value.threadId === 't0')?.ref, step.refs[0])
  assert.notEqual(step.refs[0], old.ref)
})
