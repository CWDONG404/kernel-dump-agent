import assert from 'node:assert/strict'
import test from 'node:test'
import { allowance, exercisePolicy, fresh, practice, simulatedGateway } from '../scripts/v2-harness'
import { Investigator } from '../src/main/v2/agent'
import { revise } from '../src/main/v2/judgment'
import { decodePlan, preparePlan } from '../src/main/v2/planning'
import type { ModelReply } from '../src/main/v2/models'
import type { AskScope, GrantFields, Turn } from '../src/shared/v2/case'

const raw: GrantFields = { question: true, names: false, versions: false }
const prompt = '请检查 OrbitBus.sys 其他线程'
const response = '你问的是 OrbitBus.sys，当前证据不足，应先检查其他线程。'
async function fixture() {
  const scene = await practice()
  const local = new Investigator(scene.collector)
  const ask = (goal: string, scope: AskScope = 'B') =>
    local.ask({ goal, scope, method: 'local', strategy: 'D3' }, fresh())
  return { ...scene, ask }
}

test('第 3 次及以后用指代追问仍查同一对象，不按首位候选补查另一模块的队列', async () => {
  const { ask } = await fixture()
  for (const text of [
    '为什么是 OrbitBus.sys？',
    '那它可能是受害者吗？',
    '那它有哪些反证？',
    '这个驱动还有什么证据？'
  ]) {
    const turn = await ask(text)
    assert.match(turn.answer, /OrbitBus\.sys/)
    assert.doesNotMatch(turn.answer, /AsterFlt\.sys/)
    assert.equal(turn.actions, 0)
    assert.deepEqual(
      turn.hypotheses.map((h) => h.id),
      ['NB_0']
    )
  }
  const next = await ask('检查该模块在其他线程的参与情况')
  assert(next.actions > 0)
  assert.match(next.answer, /OrbitBus\.sys.*其他线程/)
  assert(next.endVersion > next.startVersion)
  const after = await ask('它的反证是什么？')
  assert.match(after.answer, /OrbitBus\.sys/)
  assert.equal(after.actions, 0)
})

test('指代链中断后不能恢复旧焦点，外部版本变动、跨范围、多名称均须澄清', async () => {
  for (const reason of ['version', 'scope', 'multiple']) {
    const { ask, file } = await fixture()
    await ask(reason === 'multiple' ? '请解释 OrbitBus.sys 和 AsterFlt.sys' : '为什么是 OrbitBus.sys？')
    await ask('那它可能是受害者吗？')
    if (reason === 'version') {
      const previous = file.judgments.at(-1)!.version
      assert(revise(file, '模拟另一轮核对', ['发生独立核验']).version > previous)
    }
    const scope = reason === 'scope' ? 'C' : 'B'
    for (const text of ['该模块有什么反证？', '它还值得查吗？']) {
      const turn = await ask(text, scope)
      assert.equal(turn.actions, 0)
      assert.match(turn.answer, /重新点名/)
      assert.doesNotMatch(turn.answer, /OrbitBus\.sys|AsterFlt\.sys/)
    }
    await ask('为什么是 HorizonHid.sys？', scope)
    assert.match((await ask('它的符号有问题吗？', scope)).answer, /HorizonHid\.sys/)
  }
})

test('降为匿名后连续指代的专属引用、模块、目录和历史均不能暴露旧对象', async () => {
  for (const names of [true, false]) {
    const bodies = []
    for (const name of ['OrbitBus.sys', 'AsterFlt.sys', 'HorizonHid.sys']) {
      const { ask, file } = await fixture()
      await ask('为什么是 ' + name + '？')
      await ask('那它的证据呢？')
      const previous = await ask('那这个驱动的符号呢？')
      const turn: Turn = { ...previous, goal: '该模块有哪些反证？', steps: [] }
      const plan = preparePlan(file, turn, { ...allowance.fields, names }, true, 8)
      const packet = JSON.parse(plan.request.user)
      assert.equal(packet.question, undefined)
      assert.deepEqual(
        packet.history.map((t: { evidence: string[] }) => t.evidence),
        [[], [], []]
      )
      assert.doesNotMatch(plan.request.user, /questionIndex|HorizonHid|那它的证据/)
      bodies.push(JSON.stringify(plan.request))
    }
    assert.equal(new Set(bodies).size, 1)
  }
})

for (const tools of [true, false]) {
  test('只授权本轮原文时可复述点名驱动并执行有效动作 · ' + (tools ? '工具' : '结构化'), async (t) => {
    const { collector, file } = await fixture()
    const previews: string[] = []
    const srv = await simulatedGateway((packet) => {
      const check = packet.choices.find((c) => c.actions[0]?.op === 'threads')
      return {
        ...exercisePolicy(packet),
        refs: [file.samples[1]!.power!.ref],
        interpretation: response,
        select: check ? [check.id] : []
      }
    }, tools)
    t.after(srv.close)
    const model = new Investigator(collector, {
      model: srv.model,
      consent: async (p) => {
        previews.push(p.payload)
        return true
      }
    })
    const turn = await model.ask(
      {
        goal: prompt,
        scope: 'B',
        strategy: 'D3',
        method: 'model',
        grant: { ...allowance, fields: raw, pause: true }
      },
      fresh()
    )
    assert.equal(turn.actions, 1, turn.stop)
    assert.equal(turn.calls, 2)
    assert.equal(turn.steps.find((s) => s.action)?.action?.op, 'threads')
    assert.equal(turn.modelNote, response)
    assert.deepEqual(previews, srv.bodies)
    for (const body of srv.bodies) {
      const input = JSON.parse(JSON.parse(body).messages[1].content)
      assert.equal(input.question, prompt)
      const [b] = input.samples
      const subject = b.modules.find((m: { questionIndex?: number }) => m.questionIndex === 1)
      assert.equal(subject.module, b.power.layers[1].module)
      assert.equal(subject.ref, file.samples[1]!.moduleRefs.m2)
      delete input.question
      assert.doesNotMatch(JSON.stringify(input), /OrbitBus|AsterFlt|HorizonHid|5\.1\.2/)
    }
  })
}

test('当前问题允许的别名只限同样本、当代、有依据的唯一加载实例，不扩展到其他名称', async () => {
  for (const kind of [
    'valid',
    'missing',
    'ambiguous',
    'unloaded',
    'old',
    'foreign',
    'partial',
    'absent',
    'manual',
    'historical'
  ]) {
    const { ask, file } = await fixture()
    const b = file.samples[1]!
    const m = b.modules[2]!
    const previous = await ask('为什么是 OrbitBus.sys？')
    const goal = kind === 'historical' ? '那它呢？' : kind === 'missing' ? '解释 Missing.sys' : prompt
    if (kind === 'ambiguous') b.modules.push({ ...m, id: 'other' })
    if (kind === 'unloaded') m.loaded = false
    if (kind === 'partial') b.moduleCoverage = 'partial'
    const row = file.evidence.find((e) => e.id === b.moduleRefs.m2)!
    if (kind === 'old') row.epoch--
    if (kind === 'absent') row.coverage = 'absent'
    if (kind === 'manual') row.source = 'manual'
    if (kind === 'foreign') b.moduleRefs.m2 = file.samples[0]!.moduleRefs.m2!
    const turn = { ...previous, goal }
    const create = () => preparePlan(file, turn, raw, true, 8)
    if (kind === 'foreign') {
      assert.throws(create, /范围/)
      continue
    }
    const plan = create()
    const reply = (text: string) =>
      decodePlan(
        {
          toolCalls: [],
          text: JSON.stringify({
            hypothesis: '待查',
            test: '复核',
            select: [],
            refs: [b.power!.ref],
            interpretation: text
          })
        } as unknown as ModelReply,
        plan,
        turn,
        8
      )
    if (kind === 'valid') assert.doesNotThrow(() => reply(response))
    else {
      assert.throws(() => reply(response), /模块/)
      assert.doesNotMatch(plan.request.user, /questionIndex/)
    }
    for (const invalid of [
      'Missing.sys',
      'AsterFlt.sys',
      'FakeOrbitBus.sys',
      'OrbitBus.dll',
      'OrbitBus.sys 就是根因。'
    ])
      assert.throws(() => reply(invalid), /模块|归因/)
  }
})

test('多份样本独立对应本轮名称，按原文顺序去重，关闭原文后不带点名序号', async () => {
  const { ask, file } = await fixture()
  const previous = await ask('请解释现场', 'BC')
  const goal = '请比较 Missing.sys、orbitbus.SYS、OrbitBus.sys 和 AsterFlt.sys'
  const c = file.samples[2]!
  c.modules.push({ ...c.modules[2]!, id: 'm8', index: 8 })
  c.moduleRefs.m8 = c.moduleRefs.m2!
  const view = (fields: GrantFields) => preparePlan(file, { ...previous, goal }, fields, true, 8)
  const named = view(raw)
  const [bRow, cRow] = JSON.parse(named.request.user).samples
  type Module = { questionIndex?: number; module: string }
  const match = (row: { modules: Module[] }, i: number) => row.modules.find((m) => m.questionIndex === i)
  assert.equal(match(bRow, 1), undefined)
  assert.equal(match(bRow, 2)?.module, bRow.power.layers[1].module)
  assert.equal(match(bRow, 3)?.module, bRow.power.layers[0].module)
  assert.equal(match(cRow, 2), undefined)
  assert.equal(match(cRow, 3)?.module, cRow.power.layers[0].module)
  assert.doesNotMatch(JSON.stringify([bRow, cRow]), /Missing|OrbitBus|AsterFlt/)
  const anonymous = view(allowance.fields)
  assert.doesNotMatch(JSON.stringify(anonymous.request), /questionIndex|OrbitBus|AsterFlt|Missing/)
  assert.equal(anonymous.visibleNames?.size, 0)
})

test('本轮原文里的代词不能自动授权旧模块名，即便本机能连续解析', async () => {
  const requests = []
  for (const name of ['HorizonHid.sys', 'OrbitBus.sys']) {
    const { ask, file } = await fixture()
    await ask('为什么是 ' + name + '？')
    const last = await ask('它可能是上游吗？')
    assert(last.answer.includes(name))
    const turn = { ...last, goal: '它有什么反证？' }
    const plan = preparePlan(file, turn, raw, true, 8)
    assert.equal(plan.visibleNames?.size, 0)
    assert.doesNotMatch(JSON.stringify(plan.request), /questionIndex|HorizonHid|OrbitBus/)
    assert.equal(JSON.parse(plan.request.user).question, turn.goal)
    requests.push(plan.request)
  }
  assert.deepEqual(requests[0], requests[1])
})

test('会话重开或延迟加载后，模块维护记录仍可验证点名对象，失败行不作为依据', async () => {
  for (const op of ['session-module', 'session-reload', 'symbol-refresh']) {
    const { ask, file, journal } = await fixture()
    const b = file.samples[1]!
    const record = journal.add('B', { op, source: 'replay', coverage: 'complete', title: '', detail: '' }, {})
    b.moduleRefs.m2 = record.id
    const turn = await ask('为什么是 OrbitBus.sys？')
    assert.match(turn.answer, /OrbitBus\.sys.*第 2 层/)
    assert(turn.refs.includes(record.id))
    const plan = () => preparePlan(file, turn, raw, true, 8)
    assert.match(plan().request.user, /questionIndex/)
    record.coverage = 'failed'
    const failed = await ask('为什么是 OrbitBus.sys？')
    assert.doesNotMatch(failed.answer, /第 2 层/)
    assert(!failed.refs.includes(record.id))
    assert.doesNotMatch(plan().request.user, /questionIndex/)
  }
})
