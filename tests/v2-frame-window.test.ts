import assert from 'node:assert/strict'
import test from 'node:test'
import { allowance, fresh, practice, simulatedGateway } from '../scripts/v2-harness'
import { Investigator } from '../src/main/v2/agent'
import { decodePlan, preparePlan } from '../src/main/v2/planning'
import { frameQuestion } from '../src/main/v2/frame-window'
import { interpret } from '../src/main/v2/reasoning'
import type { ModelReply } from '../src/main/v2/models'
import type { AskScope, Turn } from '../src/shared/v2/case'

function turn(goal: string, scope: AskScope = 'B'): Turn {
  return {
    goal,
    scope,
    id: '',
    at: '',
    method: 'model',
    strategy: 'D3',
    calls: 0,
    actions: 0,
    elapsedMs: 0,
    startVersion: 1,
    endVersion: 1,
    refs: [],
    steps: [],
    hypotheses: [],
    answer: '',
    stop: ''
  }
}
async function sample() {
  const { file, collector, journal } = await practice()
  const b = file.samples[1]!,
    base = b.stacks[0]!
  const ask = (goal: string, scope: AskScope = 'B') =>
    new Investigator(collector).ask({ goal, scope, method: 'local', strategy: 'D3' }, fresh())
  const plan = (goal: string, question: boolean, scope: AskScope = 'B') =>
    preparePlan(file, turn(goal, scope), { ...allowance.fields, question }, false, 8, true)
  const add = (threadId: string, length: number, exception = false) => {
    const value = {
      ...structuredClone(base.value),
      threadId,
      frames: Array.from({ length }, (_, i) => ({ ...base.value.frames[i % 4]!, index: i }))
    }
    const row = journal.add(
      'B',
      { source: 'replay', op: exception ? 'exception' : 'stack', coverage: 'complete', title: '', detail: '' },
      value
    )
    const stack = { ref: row.id, value }
    b.stacks.push(stack)
    return stack
  }
  return { file, b, base, ask, plan, add, collector, journal }
}

function reply(refs: string[], interpretation = '已核实所选两帧。') {
  const data: Pick<ModelReply, 'toolCalls' | 'text'> = {
    toolCalls: [],
    text: JSON.stringify({ hypothesis: '', test: '', interpretation, select: [], refs })
  }
  return data as ModelReply
}

test('原文未授权时指定帧问答完全留在本机，授权后只复核可见片段', async (t) => {
  const { file, base, collector } = await sample()
  const goal = base.ref + ' 第 2/3 帧是否同模块？'
  const sent: unknown[] = []
  const service = await simulatedGateway((packet) => {
    sent.push(packet)
    return {
      hypothesis: '所选帧位置可比。',
      test: '核对映像覆盖。',
      interpretation: '两帧属于同一加载映像。',
      select: [],
      refs: [base.ref]
    }
  })
  t.after(service.close)
  const agent = new Investigator(collector, { model: service.model, consent: async () => true })
  const input = { method: 'model' as const, goal, scope: 'B' as const, strategy: 'D3' as const, grant: allowance }
  const denied = await agent.ask(input, fresh())
  assert.equal(denied.calls, 0)
  assert.equal(denied.actions, 0)
  assert.equal(file.sends.length, 0)
  assert.equal(sent.length, 0)
  assert.match(denied.stop, /未授权.*本机/)
  assert.match(denied.answer, /同一加载映像/)
  const previewOnly = { ...input, grant: { ...allowance, fields: { ...allowance.fields, question: true } } }
  const blocked = await agent.ask({ ...previewOnly, goal: 'E99999 第 3 帧是什么？' }, fresh())
  assert.equal(blocked.calls, 0)
  assert.equal(sent.length, 0)
  const reviewed = await agent.ask(previewOnly, fresh())
  assert.equal(reviewed.calls, 1)
  assert.equal(reviewed.actions, 0)
  assert.equal(file.sends.length, 1)
  assert.equal(sent.length, 1)
  assert.deepEqual(reviewed.modelRefs, [base.ref])
  assert.deepEqual(Reflect.get(sent[0] as object, 'choices'), [])
})

test('点名帧号直接核实原记录和映像范围，按实际帧号而非数组序号，完全不走调试器', async () => {
  const { base, b, collector, ask, file } = await sample()
  collector.run = async () => {
    throw Error('不应重新取证')
  }
  const before = file.evidence.length
  const same = await ask(base.ref + ' 第 2/3 帧是否同模块？')
  assert.equal(same.actions, 0)
  assert.equal(same.calls, 0)
  assert.match(same.answer, /同一加载映像/)
  assert.match(same.answer, /ntoskrnl\.exe/)
  assert(same.refs.includes(base.ref) && same.refs.includes(b.moduleRefs.m0!))
  assert.equal(file.evidence.length, before)
  base.value.frames.reverse()
  const left = base.value.frames.find((f) => f.index === 2)!
  left.moduleId = 'm1'
  left.module = 'AsterFlt.sys'
  left.ip = b.modules[1]!.base
  left.rva = '0x0'
  const different = await ask('复查 ' + base.ref + ' 当前线程的第 2 帧和第 3 帧是否同一个模块？')
  assert.match(different.answer, /不同加载映像/)
  assert.match(different.answer, /AsterFlt\.sys/)
})

test('保留当前和异常栈，未投影栈不能借 attempts、配对或历史取得可引证资格', async () => {
  const { base, file, add, plan } = await sample()
  const exception = add('exception', 8, true)
  const old = add('t1', 24)
  for (let i = 2; i <= 9; i++) add('t' + i, 4)
  const goal = '检查已有记录'
  file.judgments
    .at(-1)!
    .pairs.find((p) => p.left === 'B' && p.right === 'C')!
    .refs.unshift(old.ref)
  file.turns.push({ ...turn('复查现有线程', 'BC'), refs: [old.ref] })
  const prepared = plan(goal, false, 'BC')
  const data = JSON.parse(prepared.request.user)
  const stacks = data.samples[0].stacks
  assert.equal(stacks.length, 6)
  assert(stacks.some((st: { ref: string }) => st.ref === base.ref))
  assert(stacks.some((st: { ref: string }) => st.ref === exception.ref))
  assert(!prepared.refs.has(old.ref))
  assert(!prepared.request.user.includes(old.ref))
  assert.throws(() => decodePlan(reply([old.ref]), prepared, turn(goal, 'BC'), 8), /引用/)
})

test('只有本轮授权原文才能按编号取回旧的栈片段，匿名的正文、目录和引用不受点名影响', async () => {
  const { base, add, plan } = await sample()
  const old = add('t1', 24)
  for (let i = 2; i <= 10; i++) add('t' + i, 4)
  const goal = old.ref + ' 第 12/13 帧是否同模块？'
  const other = base.ref + ' 第 1/2 帧是否同模块？'
  const a = plan(goal, false),
    b = plan(other, false)
  assert.deepEqual(a.request, b.request)
  assert.deepEqual([...a.refs], [...b.refs])
  assert(a.menu.length && !a.refs.has(old.ref))
  const picked = plan(goal, true)
  assert.equal(picked.menu.length, 0)
  assert(picked.refs.has(old.ref))
  const input = JSON.parse(picked.request.user)
  const row = input.samples[0].stacks.find((st: { ref: string }) => st.ref === old.ref)
  assert.deepEqual(row.window.indices, [12, 13])
  assert.equal(row.paths.length, 2)
  assert.equal(row.window.before, 12)
  assert.equal(row.window.after, 10)
  assert.equal(row.window.sameImage, true)
  assert(!/ntoskrnl|AsterFlt|0xffff|KeBugCheckEx|TRACE_PRIVATE/.test(picked.request.user))
})

test('帧号支持中文、十六进制、起点和离散帧，超长区间、重复和矛盾编号不猜', () => {
  for (const [text, expected] of [
    ['E008 第 2/3 帧', [2, 3]],
    ['Ｅ００８ 第二帧和第三帧', [2, 3]],
    ['E008 0a/0b 帧', [10, 11]],
    ['E008 frame #0x0a and #0x0b', [10, 11]],
    ['E008 其他线程栈的第 2/3/4 帧', [2, 3, 4]],
    ['E008 第 2 帧至第 5 帧', [2, 3, 4, 5]],
    ['E008 第 1 帧与第 22 帧', [1, 22]]
  ] as const) {
    const q = frameQuestion(text)
    assert.deepEqual(q?.numbers, expected, text)
    assert.equal(q?.issue, undefined, text)
    assert(q?.direct, text)
  }
  assert(!frameQuestion('E008 第2帧的偏移是多少？')?.from)
  assert(frameQuestion('E008 从第 0x0a 帧开始看调用栈')?.from)
  assert(frameQuestion('E008 栈帧偏移 10')?.from)
  for (const goal of [
    'E008 E009 第1帧',
    'E008 第10至2帧',
    'E008 第1至9帧',
    'E008 第2、2帧',
    'E008 第2.5帧',
    'E008 第-2帧',
    'E008 第1/2/3/4/5/6/7/8/9帧',
    'E008 第999999帧'
  ])
    assert(frameQuestion(goal)?.issue, goal)
  assert.equal(frameQuestion('E008.sys 第2帧'), undefined)
  assert.equal(frameQuestion('E008 第2/3帧，继续调查其他线程')?.direct, false)
})

test('授权的起点和离散窗口只引入指定栈和两种现场，缺帧与原始截断独立披露', async () => {
  const { base, add, plan, ask } = await sample()
  const exception = add('exception', 6, true)
  const target = add('t1', 24)
  add('t2', 64)
  const read = (question: string) => {
    const p = plan('样本 B ' + target.ref + ' ' + question, true)
    const stacks = JSON.parse(p.request.user).samples[0].stacks
    assert.deepEqual(
      stacks.map((st: { ref: string }) => st.ref),
      [base.ref, exception.ref, target.ref]
    )
    return stacks.at(-1)
  }
  const offset = read('从第 0x0a 帧开始看调用栈')
  assert.deepEqual(offset.window.indices, [10, 11, 12, 13, 14, 15, 16, 17])
  assert.equal(offset.paths.length, 8)
  assert.equal(offset.window.before, 10)
  assert.equal(offset.window.after, 6)
  assert.equal(offset.truncated, true)
  assert.equal(offset.window.sourceTruncated, false)
  const spread = read('第 1 帧和第 22 帧')
  assert.deepEqual(spread.window.indices, [1, 22])
  assert.equal(spread.window.before, 1)
  assert.equal(spread.window.between, 20)
  assert.equal(spread.window.after, 1)
  target.value.truncated = true
  const edge = read('第 23/24 帧是否同模块')
  assert.equal(edge.window.sourceTruncated, true)
  assert.equal(edge.window.sameImage, undefined)
  assert.deepEqual(edge.window.missing, [24])
  const local = await ask(target.ref + ' 第23/24帧是否同模块')
  assert.match(local.answer, /#24（0x18） 不在已取得的帧中/)
  assert.match(local.answer, /证据不足/)
  assert.match(local.answer, /原栈已截断/)
  assert(local.refs.includes(target.ref))
  assert.equal(local.actions, 0)
})

test('本样本本代唯一可用记录才能按编号取回，失效、别的样本和异常栈不能相互代替', async () => {
  const { base, ask, plan, file } = await sample()
  const goal = base.ref + ' 第 2/3 帧'
  for (const [question, scope] of [
    [goal, 'AC'],
    ['样本 A ' + goal, 'AB'],
    ['异常栈 ' + goal, 'B']
  ] as const) {
    const local = await ask(question, scope)
    assert.equal(local.actions, 0)
    assert.match(local.answer, /找不到/)
    assert(!local.refs.includes(base.ref))
    assert.throws(() => plan(question, true, scope), /未发送/)
  }
  const row = file.evidence.find((e) => e.id === base.ref)!
  const original = { ...row }
  for (const change of [
    { epoch: row.epoch + 1 },
    { source: 'dbgeng' },
    { coverage: 'cancelled' },
    { coverage: 'absent' },
    { op: 'module' }
  ]) {
    Object.assign(row, change)
    const local = await ask(goal)
    assert.match(local.answer, /找不到/)
    assert(!local.refs.includes(base.ref))
    assert.throws(() => plan(goal, true), /未发送/)
    Object.assign(row, original)
  }
  file.evidence.push({ ...row })
  assert.match((await ask(goal)).answer, /找不到/)
  assert.throws(() => plan(goal, true), /未发送/)
})

test('映像偏移矛盾、凭据失效和同名不同加载范围分别核验，不凭别名推断', async () => {
  const { base, b, plan, ask } = await sample()
  const goal = base.ref + ' 第 2/3 帧是否同模块？'
  const row = () => JSON.parse(plan(goal, true).request.user).samples[0].stacks[0]
  const left = base.value.frames[2]!
  left.rva = '0x999'
  const local = await ask(goal)
  assert.match(local.answer, /冲突/)
  assert.match(local.answer, /证据不足/)
  assert(local.refs.includes(b.moduleRefs.m0!))
  assert.equal(row().paths[0], null)
  assert.equal(row().window.sameImage, undefined)
  b.modules[1]!.name = b.modules[0]!.name
  left.moduleId = 'm1'
  left.ip = b.modules[1]!.base
  left.rva = '0x0'
  assert.equal(row().paths[0], row().paths[1])
  assert.equal(row().window.sameImage, false)
  assert.match((await ask(goal)).answer, /不同加载映像/)
  b.moduleRefs.m1 = base.ref
  assert.equal(row().paths[0], null)
  assert.equal(row().window.sameImage, undefined)
  assert.match((await ask(goal)).answer, /无法判断/)
})

test('仅可引用实际点名的栈，匿名历史不回送选中记录，本机定论不随模型文字改变', async () => {
  const { file, base, b, plan, ask } = await sample()
  const goal = base.ref + ' 第 2/3 帧是否同模块？'
  const prepared = plan(goal, true)
  assert(prepared.refs.has(b.moduleRefs.m0!))
  assert.throws(() => decodePlan(reply([b.moduleRefs.m0!]), prepared, turn(goal), 8), /指定的栈/)
  assert.doesNotThrow(() => decodePlan(reply([base.ref]), prepared, turn(goal), 8))
  await ask(goal)
  const history = JSON.parse(plan('解释当前记录', false).request.user).history
  assert.deepEqual(history.at(-1).evidence, [])
  file.grant = {
    configId: '',
    provider: '',
    endpoint: '',
    model: '',
    scope: ['B'],
    fields: { ...allowance.fields, question: true },
    created: '',
    expires: '',
    remaining: 1,
    byteBalance: 1,
    pause: true
  }
  const explain = (modelNote: string) => interpret(file, { ...turn(goal), calls: 1, modelNote }).answer
  assert.match(explain('两帧在不同模块。'), /同一加载映像.*\n模型意见可能.*冲突/)
  assert.doesNotMatch(explain('会落在不同模块吗？'), /冲突/)
  assert.doesNotMatch(explain('不能确定是否位于不同模块。'), /冲突/)
  file.grant.fields.question = false
  assert.match(explain('属于不同模块。'), /未授权本轮原文/)
  assert.doesNotMatch(explain('属于不同模块。'), /冲突/)
})
