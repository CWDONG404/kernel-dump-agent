import test from 'node:test'
import assert from 'node:assert/strict'
import { Investigator, investigationInput } from '../src/main/v2/agent'
import {
  allowance,
  exercisePolicy,
  fresh,
  practice,
  simulatedGateway,
  type SyntheticInput
} from '../scripts/v2-harness'
import {
  askScopes,
  askTargets,
  current,
  scopeLabel,
  type CaseFile,
  type IndexRow,
  type Target,
  type Turn
} from '../src/shared/v2/case'
import { preparePlan } from '../src/main/v2/planning'
import { inScope, options } from '../src/main/v2/reasoning'
import { project } from '../src/main/v2/reports/projection'
import { Vault } from '../src/main/v2/vault'
import { requestShape, Workspace, type Host } from '../src/main/v2/workspace'

function targetsOf(file: CaseFile, refs: string[]) {
  return refs.map((id) => file.evidence.find((e) => e.id === id)?.target)
}
function inside(file: CaseFile, turn: Turn, selected: Target[]) {
  for (const step of turn.steps) {
    if (step.action) assert(selected.includes(step.action.sample))
    else assert.equal(step.sample, turn.scope)
  }
  const refs = [
    ...turn.refs,
    ...(turn.modelRefs ?? []),
    ...turn.steps.flatMap((step) => step.refs),
    ...turn.hypotheses.flatMap((h) => [...h.support, ...h.against])
  ]
  assert(refs.length > 0)
  for (const id of targetsOf(file, refs)) assert(id && id !== 'all' && selected.includes(id), String(id))
}
const question = { goal: '比较共同机制', method: 'local', strategy: 'D3' } as const
for (const scope of ['AB', 'AC', 'BC'] as const) {
  test('本地只比较 ' + scope + '，另一个样本的既有事实不决定该对的调查结论', async () => {
    const { file, collector } = await practice('counterexample')
    const selected = file.samples.filter((s) => scope.includes(s.id))
    const excluded = file.samples.find((s) => !scope.includes(s.id))!
    const original = structuredClone(excluded)
    const turn = await new Investigator(collector).ask({ ...question, scope }, fresh())
    assert.deepEqual(excluded, original)
    assert.deepEqual(
      turn.steps.map((step) => step.sample),
      selected.filter((s) => s.id !== 'A').map((s) => s.id)
    )
    assert.deepEqual(
      turn.hypotheses.map((h) => h.id),
      ['P' + scope]
    )
    assert.equal(turn.hypotheses[0]!.verdict, scope === 'BC' ? 'challenged' : 'blocked')
    assert.deepEqual(turn.answer.match(/[ABC] \/ [ABC]/g), [scope.split('').join(' / ')])
    assert.doesNotMatch(turn.answer, new RegExp('样本 ' + excluded.id + '|' + excluded.id + ' 缺少'))
    inside(
      file,
      turn,
      selected.map((s) => s.id)
    )
  })
}

test('缺失样本时拒绝调查，不把双选降级为单份，也不产生预览或请求', async (t) => {
  const { file, collector } = await practice()
  file.samples.pop()
  const srv = await simulatedGateway()
  t.after(() => srv.close())
  const worker = new Investigator(collector, { model: srv.model, consent: async () => assert.fail('不应预览') })
  for (const method of ['model', 'local'] as const) {
    await assert.rejects(worker.ask({ ...question, method, scope: 'BC', grant: allowance }, fresh()), /范围|样本/)
  }
  assert.deepEqual(file.turns, [])
  assert.deepEqual(srv.bodies, [])
  assert.deepEqual(inScope(file, 'BC'), [])
  assert.deepEqual(options(file, 'BC', question.goal), [])
  for (const scope of ['BA', 'AA', 'ABC', 'A/B', 'ACB', 'ab', 'D']) {
    assert(!investigationInput.safeParse({ ...question, scope }).success)
  }
  assert.equal((await worker.ask({ ...question, scope: 'AB' }, fresh())).scope, 'AB')
  file.samples.push(file.samples[1]!)
  await assert.rejects(worker.ask({ ...question, scope: 'AB' }, fresh()), /范围|样本/)
})

test('样本对仅扩展提问、历史与调查进度，不能冒充人工记录、复测或单样本调试目标', () => {
  for (const scope of askScopes) {
    assert(requestShape.safeParse({ op: 'ask', input: { ...question, scope } }).success)
    assert.deepEqual(askTargets(scope), scope === 'all' ? ['A', 'B', 'C'] : scope.split(''))
    assert.equal(
      scopeLabel(scope),
      scope === 'all' ? '全案' : scope.length === 1 ? '样本 ' + scope : scope.split('').join(' / ')
    )
  }
  for (const operation of [
    { op: 'manual', entry: { sample: 'AB', title: '调查', text: '合成' } },
    { op: 'trial', entry: { target: 'AC', build: '1', scene: '恢复', runs: 1, outcome: 'missing', note: '' } },
    { op: 'tool', action: { sample: 'BC', op: 'threads' } }
  ])
    assert(!requestShape.safeParse(operation).success)
})

const grant = { ...allowance, fields: { question: false, names: true, versions: true }, requests: 8, bytes: 160000 }
function packet(body: string) {
  return JSON.parse(JSON.parse(body).messages[1].content) as SyntheticInput & {
    pairs: { pair: string; refs: string[] }[]
    recent: { sample: string }[]
    history: { evidence: string[] }[]
  }
}
function checkProjection(file: CaseFile, body: string, selected: Target[]) {
  const data = packet(body)
  assert.deepEqual(
    data.samples.map((s) => s.sample),
    selected
  )
  assert.deepEqual(data.pairs?.map((p) => p.pair) ?? [], selected.length === 2 ? [selected.join('')] : [])
  assert(data.choices.flatMap((k) => k.actions).every((a) => selected.includes(a.sample as Target)))
  assert(data.recent.every((a) => selected.includes(a.sample as Target)))
  const ids = JSON.stringify(data).match(/\bE\d{3,}\b/g) ?? []
  assert(ids.length > 0)
  for (const target of targetsOf(file, ids))
    assert(target && target !== 'all' && selected.includes(target), String(target))
  return data
}

for (const strategy of ['B+', 'D3'] as const) {
  test('模型 ' + strategy + ' 先选 C 再选 B，包含名称和版本授权也不带入 A 的数据、问题与历史', async (t) => {
    const { file, collector } = await practice()
    const worker = new Investigator(collector)
    await worker.ask({ ...question, goal: '为什么 PRIVATE_ALL', scope: 'all' }, fresh())
    await worker.ask({ ...question, goal: '为什么 PRIVATE_AB', scope: 'AB' }, fresh())
    const prior = await worker.ask({ ...question, goal: '为什么 PRIVATE_BC', scope: 'BC' }, fresh())
    const a = file.samples[0]!
    a.modules[1]!.name = 'OnlyA_Private.sys'
    a.modules[1]!.version = '199.99.77.66'
    a.open!.value.build = 229998
    prior.refs.push(a.open!.ref)
    current(file)!
      .pairs.find((p) => p.left === 'B')!
      .refs.unshift(a.open!.ref)
    const original = structuredClone(a)
    const srv = await simulatedGateway((input) => {
      const output = exercisePolicy(input)
      const next = input.choices.findLast((k) => k.actions.length === 1 && k.actions[0]?.op === 'wait')
      return { ...output, select: next ? [next.id] : [] }
    }, strategy === 'D3')
    t.after(srv.close)
    const previews: string[] = []
    const agent = new Investigator(collector, {
      model: srv.model,
      consent: async (p) => {
        assert.match(p.detail, /B \/ C/)
        previews.push(p.payload)
        return true
      }
    })
    const turn = await agent.ask(
      {
        ...question,
        goal: '比较共同机制 PRIVATE_GOAL',
        method: 'model',
        scope: 'BC',
        strategy,
        grant: { ...grant, pause: true }
      },
      fresh()
    )
    assert.equal(turn.calls, 3, turn.stop)
    assert.deepEqual(previews, srv.bodies)
    assert.deepEqual(
      turn.steps.filter((s) => s.action).map((s) => s.sample),
      ['C', 'B']
    )
    assert.deepEqual(file.grant?.scope, ['B', 'C'])
    assert.deepEqual(original, a)
    for (const [i, body] of previews.entries()) {
      assert.doesNotMatch(body, /PRIVATE_|OnlyA_Private|199\.99\.77\.66|229998/)
      const data = checkProjection(file, body, ['B', 'C'])
      assert.equal(data.history.length, 1)
      assert.deepEqual(
        data.recent.map((r) => r.sample),
        ['C', 'B'].slice(0, i)
      )
    }
    assert.equal(turn.hypotheses[0]?.id, 'PBC')
    assert.equal(turn.hypotheses[0]?.verdict, 'challenged')
    assert.match(turn.answer, /B \/ C/)
    assert.doesNotMatch(turn.answer, /A \/|OnlyA_Private/)
    inside(file, turn, ['B', 'C'])
    assert.equal(project(file).turns.at(-1)?.target, 'B / C')
  })
}

test('全案授权可按更小范围使用，改授 AC 后历史不回流；再问 AB、BC、B 或全案均停止', async (t) => {
  const { file, collector } = await practice()
  const srv = await simulatedGateway((input) => ({ ...exercisePolicy(input), select: [] }))
  t.after(srv.close)
  let previews = 0
  const agent = new Investigator(collector, {
    model: srv.model,
    consent: async () => {
      previews++
      return true
    }
  })
  const ask = { ...question, method: 'model' } as const
  await agent.ask({ ...ask, scope: 'all', grant }, fresh())
  const first = await agent.ask({ ...ask, scope: 'AC' }, fresh())
  assert.equal(previews, 1)
  assert.equal(file.grant!.remaining, grant.requests - 2)
  assert.equal(checkProjection(file, srv.bodies.at(-1)!, ['A', 'C']).history.length, 0)
  inside(file, first, ['A', 'C'])
  for (const invalid of ['AB', 'BC', 'B', 'all'] as const) {
    const narrow = await agent.ask({ ...ask, scope: 'AC', grant: allowance }, fresh())
    assert.equal(narrow.calls, 1, narrow.stop)
    assert.deepEqual(file.grant!.scope, ['A', 'C'])
    const subset = await agent.ask({ ...ask, scope: 'C' }, fresh())
    assert.equal(subset.calls, 1, subset.stop)
    assert.equal(checkProjection(file, srv.bodies.at(-1)!, ['C']).history.length === 0, invalid === 'AB')
    const before = srv.bodies.length
    const denied = await agent.ask({ ...ask, scope: invalid }, fresh())
    assert.equal(denied.calls, 0)
    assert.equal(srv.bodies.length, before)
    assert.equal(file.grant, undefined)
  }
})

test('第三个样本的真实 E 编号仍然不属于本次调查，后续回合不可引用', async (t) => {
  const { file, collector } = await practice()
  const denied = file.samples[0]!.open!.ref
  let i = 0
  const srv = await simulatedGateway((input) => {
    const out = exercisePolicy(input)
    return ++i === 1 ? out : { ...out, refs: [denied] }
  })
  t.after(srv.close)
  const turn = await new Investigator(collector, { model: srv.model, consent: async () => true }).ask(
    { ...question, scope: 'BC', method: 'model', grant },
    fresh()
  )
  assert.equal(turn.calls, 2)
  assert.equal(turn.actions, 1)
  assert.equal(turn.steps.at(-1)?.source, 'denied')
  assert.equal(turn.modelNote, undefined)
  assert(!turn.refs.includes(denied))
  inside(file, turn, ['B', 'C'])
})

test('直接事实引用错绑到未选样本时，整次请求在预览和发送之前中止', async (t) => {
  const { file, collector } = await practice()
  file.samples[1]!.power!.ref = file.samples[0]!.power!.ref
  const srv = await simulatedGateway()
  t.after(srv.close)
  let prompted = false
  const agent = new Investigator(collector, {
    model: srv.model,
    consent: async () => {
      prompted = true
      return true
    }
  })
  const turn = await agent.ask({ ...question, method: 'model', scope: 'BC', grant }, fresh())
  assert.equal(turn.calls, 0)
  assert.equal(prompted, false)
  assert.deepEqual(srv.bodies, [])
  assert.equal(turn.steps.at(-1)?.source, 'denied')
  inside(file, turn, ['B', 'C'])
})

test('预览等待中选中样本被同编号替换时，旧正文和授权都不能使用', async (t) => {
  const { file, collector } = await practice()
  const srv = await simulatedGateway()
  t.after(srv.close)
  const agent = new Investigator(collector, {
    model: srv.model,
    consent: async () => {
      file.samples[1] = structuredClone(file.samples[1]!)
      return true
    }
  })
  const turn = await agent.ask({ ...question, method: 'model', scope: 'AB', grant }, fresh())
  assert.equal(turn.calls, 0)
  assert.deepEqual(srv.bodies, [])
  assert.equal(file.grant, undefined)
  assert.equal(turn.steps.at(-1)?.source, 'denied')
})

test('案件历史或最近动作含旧范围时不得越界，模型菜单和可引用集合也要收窄', async () => {
  const { file, collector } = await practice()
  const older = await new Investigator(collector).ask({ ...question, scope: 'all' }, fresh())
  const turn = { ...older, scope: 'AB' } as const
  const prepared = preparePlan(file, turn, grant.fields, true, 8)
  assert(![...prepared.refs].some((r) => file.evidence.find((e) => e.id === r)?.target === 'C'))
  const visible = JSON.parse(prepared.request.user)
  assert.deepEqual(visible.history, [])
  assert.deepEqual(
    visible.recent.map((r: { sample: string }) => r.sample),
    ['B']
  )
  assert(prepared.menu.flatMap((m) => m.items).every((i) => i.action.sample !== 'C'))
})

test('人工交接仅取两份各自绑定的事实，复测不合并第三份或全案的人工作业记录', async (t) => {
  const host: Host = {
    choose: async () => [],
    output: async () => true,
    locate() {},
    license: async () => {},
    enhance: async () => undefined
  }
  const srv = await simulatedGateway()
  t.after(srv.close)
  const app = new Workspace('', new Vault<CaseFile, IndexRow>(':memory:'), srv.model, host, () => {})
  t.after(() => app.close())
  assert((await app.request({ op: 'demo', branch: 'counterexample' })).ok)
  for (const sample of ['A', 'B']) {
    assert(
      (
        await app.request({
          op: 'manual',
          entry: {
            sample,
            state: sample === 'A' ? 'forwarded' : 'queued',
            phase: 'D0 → D3',
            moduleId: 'm1',
            title: 'PRIVATE_TITLE',
            text: 'PRIVATE_RAW'
          }
        })
      ).ok
    )
  }
  for (const target of ['all', 'A', 'B', 'C']) {
    assert(
      (
        await app.request({
          op: 'trial',
          entry: {
            target,
            build: '1.2',
            scene: 'TRACE_' + target,
            runs: 1,
            outcome: target === 'A' || target === 'all' ? 'crash' : 'pass',
            note: 'PRIVATE_NOTE'
          }
        })
      ).ok
    )
  }
  const file = app.snapshot().file!
  assert((await app.request({ op: 'ask', input: { ...question, scope: 'BC' } })).ok)
  const compare = file.turns.at(-1)!
  assert.deepEqual(
    compare.steps.map((s) => s.sample),
    ['C']
  )
  assert.match(compare.hypotheses[0]!.title, /人工标注/)
  assert.equal(compare.hypotheses[0]?.verdict, 'challenged')
  inside(file, compare, ['B', 'C'])
  const plan = preparePlan(file, compare, grant.fields, true, 8)
  assert.doesNotMatch(plan.request.user, /PRIVATE_|TRACE_|D0 → D3/)
  assert(plan.refs.has(file.samples[1]!.waits!.ref))
  assert(!plan.refs.has(file.samples[0]!.waits!.ref))
  assert((await app.request({ op: 'ask', input: { ...question, scope: 'BC', goal: '新版本还有问题吗' } })).ok)
  const retest = file.turns.at(-1)!
  assert.match(retest.answer, /TRACE_B/)
  assert.match(retest.answer, /TRACE_C/)
  assert.doesNotMatch(retest.answer, /TRACE_A|TRACE_all|仍观察到蓝屏|PRIVATE_NOTE/)
  inside(file, retest, ['B', 'C'])
})
