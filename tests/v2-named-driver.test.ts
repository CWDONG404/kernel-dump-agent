import assert from 'node:assert/strict'
import test from 'node:test'
import { allowance, exercisePolicy, fresh, practice, simulatedGateway } from '../scripts/v2-harness'
import { Journal } from '../src/main/v2/journal'
import { Investigator } from '../src/main/v2/agent'
import { revise } from '../src/main/v2/judgment'
import { bindHandoff } from '../src/shared/v2/handoff'
import { type AskScope, type CaseFile, type Target, type Turn } from '../src/shared/v2/case'

async function setup() {
  const base = await practice('counterexample')
  const worker = new Investigator(base.collector)
  const ask = (goal: string, scope: AskScope = 'BC') =>
    worker.ask({ scope, method: 'local', strategy: 'D3', goal }, fresh())
  return { ...base, ask }
}
function inside(file: CaseFile, turn: Turn, selected: Target[]) {
  for (const ref of [...turn.refs, ...turn.hypotheses.flatMap((h) => [...h.support, ...h.against])]) {
    const e = file.evidence.find((e) => e.id === ref)
    assert(e && e.target !== 'all' && selected.includes(e.target))
  }
  assert(turn.steps.every((s) => !s.action || selected.includes(s.action.sample)))
  assert(turn.actions <= 8)
}

test('点名不存在、仅加载或后缀相似的驱动，不能改答首位候选', async () => {
  const { ask, file } = await setup()
  for (const name of ['Missing.sys', 'PrefixAsterFlt.sys', 'AsterFlt.dll', 'AsterFlt.sys.bak']) {
    const turn = await ask('为什么是 ' + name + '？')
    assert.doesNotMatch(turn.answer, /AsterFlt\.sys|OrbitBus\.sys/)
    assert.match(turn.answer, /没有足以关联指定模块|未找到|名称/)
    assert.equal(turn.actions, 0)
  }
  const turn = await ask('为什么是 HORIZONHID.sys？')
  assert.match(turn.answer, /HorizonHid\.sys.*加载/)
  assert.match(turn.answer, /不匹配|不符/)
  assert.doesNotMatch(turn.answer, /AsterFlt\.sys/)
  assert.equal(turn.actions, 0)
  inside(file, turn, ['B', 'C'])
})

test('按指定模块的交接反证判别每个样本，别的模块相反的交接记录不适用', async () => {
  const { file, ask } = await setup()
  const turn = await ask('帮我查 AsterFlt.sys 的反证')
  assert.deepEqual(
    turn.steps.map((st) => st.sample + '.' + st.action?.op),
    ['B.wait', 'C.wait']
  )
  assert.match(turn.answer, /B · AsterFlt\.sys.*(?:排队|队列)/)
  assert.match(turn.answer, /C · AsterFlt\.sys.*(?:交给下层|转交)/)
  assert.match(turn.answer, /B \/ C.*(?:反驳|反例|不同)/)
  for (const [i, verdict] of [
    [1, 'supported'],
    [2, 'challenged']
  ] as const) {
    const ref = file.samples[i]!.waits!.ref
    assert(turn.refs.includes(ref))
    assert(
      turn.hypotheses.some(
        (h) => h.title.includes('AsterFlt.sys') && h.verdict === verdict && [...h.support, ...h.against].includes(ref)
      )
    )
  }
  const unrelated = await ask('为什么是 OrbitBus.sys')
  assert.doesNotMatch(unrelated.answer, /AsterFlt\.sys|发送前队列|转交给下层/)
  assert(!unrelated.refs.includes(file.samples[2]!.waits!.ref))
  inside(file, turn, ['B', 'C'])
})

test('部分模块列表、已卸载记录和同名多实例不支持确定性归属', async () => {
  const { file, ask } = await setup()
  file.samples[0]!.moduleCoverage = 'partial'
  file.samples[1]!.modules[6]!.loaded = false
  const c = file.samples[2]!
  c.modules.push({ ...c.modules[6]!, id: 'm8', index: 8 })
  c.moduleRefs.m8 = c.moduleRefs.m6!
  const turn = await ask('HorizonHid.sys 可能是受害者吗', 'all')
  assert.match(turn.answer, /A · HorizonHid\.sys.*(?:不完整|覆盖)/)
  assert.match(turn.answer, /B · .*卸载/)
  assert.match(turn.answer, /C · .*同名/)
  assert(!turn.steps.some((st) => st.sample === 'B' || st.sample === 'C'))
  const none = await ask('关于 Missing.sys 的反证', 'A')
  assert.match(none.answer, /清单不完整|覆盖不完整/)
  assert.equal(none.actions, 0)
})

test('先后查其他线程时可找到主榜外的模块，不能把栈帧升级为因果或共享对象', async () => {
  const { file, ask } = await setup()
  const s = file.samples[1]!
  const other = s.modules[2]!
  s.power!.value.layers = s.power!.value.layers.filter((l) => l.moduleId !== other.id)
  s.power!.value.devices = s.power!.value.devices.filter((l) => l.moduleId !== other.id)
  revise(file, '移除请求路径中的该模块')
  const turn = await ask('帮我复查其他线程中是否有 OrbitBus.sys', 'B')
  assert.equal(turn.steps[0]?.action?.op, 'threads')
  assert(turn.steps.some((st) => st.action?.op === 'stack' && st.action.threadId === 't2'))
  const hit = s.stacks.find((st) => st.value.threadId === 't2')!
  assert(turn.refs.includes(hit.ref))
  assert.match(turn.answer, /OrbitBus\.sys.*(?:线程|栈帧)/)
  assert.match(turn.answer, /不能证明|不足以证明/)
  assert.doesNotMatch(turn.answer, /已确认根因|责任驱动是/)
  inside(file, turn, ['B'])
  hit.value.contextRestored = false
  const rejected = await ask('为什么是 OrbitBus.sys', 'B')
  assert.doesNotMatch(rejected.answer, /t2.*帧/)
})

test('只有独立核验到的参与者才进入“还有谁”，不把被问对象自己重复列为其他人', async () => {
  const { ask, file } = await setup()
  const turn = await ask('除了 AsterFlt.sys 还有谁值得排查', 'B')
  assert.match(turn.answer, /其他.*OrbitBus\.sys/)
  assert.doesNotMatch(turn.answer, /其他[^。\n]*AsterFlt\.sys|HorizonHid\.sys/)
  inside(file, turn, ['B'])
})

test('第三个样本的人工标记不能成为本对的反证，参与人工标记必须声明来源', async () => {
  const { ask, file, journal } = await setup()
  for (const s of file.samples.slice(0, 2)) {
    const record = journal.add(
      s.id,
      { op: 'manual', source: 'manual', coverage: 'complete', title: 'PRIVATE', detail: '' },
      'PRIVATE_TEXT'
    )
    s.waits = {
      ref: record.id,
      value: {
        origin: 'manual',
        state: 'forwarded',
        phase: 'D0 → D3',
        owner: 'AsterFlt.sys',
        binding: bindHandoff(s, 'm1'),
        basis: 'PRIVATE_TEXT'
      }
    }
  }
  revise(file, '外部补证')
  const turn = await ask('AsterFlt.sys 会是受害者吗')
  assert.match(turn.answer, /B · AsterFlt\.sys.*(?:人工|手工).*(?:待|复核)/)
  assert.doesNotMatch(turn.answer, /PRIVATE|A ·/)
  assert(turn.refs.includes(file.samples[1]!.waits!.ref))
  inside(file, turn, ['B', 'C'])
})

test('未授权问题原文时，点名不同驱动不改变首轮匿名请求、工具和模块投影', async (t) => {
  const srv = await simulatedGateway((packet) => ({ ...exercisePolicy(packet), select: [] }))
  t.after(srv.close)
  for (const names of [false, true]) {
    const queries = ['HorizonHid.sys', 'Missing.sys', 'ThreadQuery.sys', 'C:\\Thread\\本机\\HorizonHid.sys']
    for (const name of queries) {
      const { collector } = await setup()
      const agent = new Investigator(collector, { model: srv.model, consent: async () => true })
      const turn = await agent.ask(
        {
          goal: '为什么怀疑 ' + name + '？',
          scope: 'BC',
          method: 'model',
          strategy: 'D3',
          grant: { ...allowance, fields: { ...allowance.fields, names } }
        },
        fresh()
      )
      assert.equal(turn.calls, 1, turn.stop)
    }
    assert.equal(new Set(srv.bodies.slice(-queries.length)).size, 1)
    assert.doesNotMatch(srv.bodies.at(-1)!, /HorizonHid|Missing\.sys|ThreadQuery/)
  }
})

test('区分点名与提问指代，严格沿用紧邻的同范围单一对象，遇到歧义或变更先澄清', async () => {
  const { ask, file } = await setup()
  const named = await ask('为什么是OrbitBus.sys？', 'BC')
  assert.match(named.answer, /OrbitBus\.sys/)
  const follow = await ask('那它会是受害者吗？', 'BC')
  assert.match(follow.answer, /OrbitBus\.sys 可能只是受影响方/)
  assert.doesNotMatch(follow.answer, /AsterFlt\.sys/)
  assert.equal(follow.actions, 0)
  assert.match(follow.answer, /上一轮/)
  inside(file, follow, ['B', 'C'])
  await ask('为什么是 OrbitBus.sys？', 'B')
  const changed = await ask('为什么是它？', 'C')
  assert.doesNotMatch(changed.answer, /OrbitBus\.sys|AsterFlt\.sys/)
  assert.match(changed.answer, /名称|点名/)
  const both = await ask('对比 "OrbitBus.sys" 和 AsterFlt.sys', 'BC')
  assert.match(both.answer, /OrbitBus\.sys/)
  assert.match(both.answer, /AsterFlt\.sys/)
  const unclear = await ask('它有什么反证？', 'BC')
  assert.equal(unclear.actions, 0)
  assert.match(unclear.answer, /名称|点名/)
  await ask('为什么是 OrbitBus.sys？', 'BC')
  revise(file, '模拟现场变化', ['重新核实现场'])
  const revised = await ask('这个驱动有什么反证？', 'BC')
  assert.equal(revised.actions, 0)
  assert.doesNotMatch(revised.answer, /OrbitBus\.sys|AsterFlt\.sys/)
})

test('点名与授权字段彼此独立，允许模型自主跳过点名模块，原文关闭后旧问题引用不能暴露目标', async (t) => {
  const srv = await simulatedGateway((packet) => {
    const other = packet.choices.find((k) => k.actions.some((a) => a.sample === 'C' && a.op === 'threads'))
    return { ...exercisePolicy(packet), select: other ? [other.id] : [] }
  })
  t.after(srv.close)
  const { file, collector } = await setup()
  const previews: string[] = []
  const agent = new Investigator(collector, {
    model: srv.model,
    consent: async (p) => {
      previews.push(p.payload)
      return true
    }
  })
  const ask = (goal: string, question: boolean, names: boolean) =>
    agent.ask(
      {
        goal,
        scope: 'BC',
        method: 'model',
        strategy: 'D3',
        grant: { ...allowance, fields: { question, names, versions: false } }
      },
      fresh()
    )
  const goal = '请查 HorizonHid.sys 的反证'
  const turn = await ask(goal, true, false)
  assert.equal(turn.calls, 2)
  assert.equal(turn.actions, 1)
  assert(turn.steps.some((st) => st.sample === 'C' && st.action?.op === 'threads'))
  assert.equal(srv.bodies[0], previews[0])
  assert.match(turn.answer, /HorizonHid\.sys/)
  const packet = (i: number) => JSON.parse(JSON.parse(srv.bodies[i]!).messages[1].content)
  const first = packet(0)
  assert.equal(first.question, goal)
  assert.doesNotMatch(JSON.stringify(first.samples), /HorizonHid\.sys|AsterFlt\.sys/)
  const next = await ask('为什么是它？', false, true)
  assert.equal(next.calls, 1)
  assert.match(next.answer, /HorizonHid\.sys/)
  const second = packet(2)
  assert.equal(second.question, undefined)
  assert.match(JSON.stringify(second.samples), /AsterFlt\.sys|OrbitBus\.sys/)
  assert.doesNotMatch(JSON.stringify(second), /HorizonHid\.sys/)
  assert.deepEqual(second.history[0].evidence, [])
  inside(file, next, ['B', 'C'])
})

test('当前有效记录必须落在本样本与本代，历史标记与错误样本引用不可支持推断', async () => {
  const { file, ask } = await setup()
  const b = file.samples[1]!,
    c = file.samples[2]!
  b.moduleRefs.m1 = file.samples[0]!.moduleRefs.m1!
  file.evidence.find((e) => e.id === c.power!.ref)!.epoch--
  const turn = await ask('为什么是 AsterFlt.sys？')
  assert.match(turn.answer, /B · .*无法核实/)
  assert.match(turn.answer, /C · AsterFlt\.sys.*加载/)
  assert.doesNotMatch(turn.answer, /槽位|发送前队列/)
  assert(!turn.refs.includes(c.power!.ref))
  assert(turn.hypotheses.every((h) => !h.support.length))
  inside(file, turn, ['B', 'C'])
})

test('设备附加和回调指针分开陈述，二者都不能坐实请求经过或回调执行', async () => {
  const { file, ask } = await setup()
  const s = file.samples[1]!,
    p = s.power!.value,
    mod = s.modules[2]!
  p.layers = p.layers.filter((l) => l.moduleId !== mod.id)
  const device = await ask('OrbitBus.sys 是否在请求上？', 'B')
  assert.match(device.answer, /设备.*附加链.*未证实该请求经过/)
  assert(!device.hypotheses.some((h) => h.verdict === 'supported'))
  assert(device.refs.includes(s.power!.ref))
  p.detailed = true
  p.layers[0]!.completionModuleId = mod.id
  p.layers[0]!.completionMapping = 'unique'
  p.layers[0]!.completionRoutine = mod.base
  s.power!.ref = new Journal(file).add(s.id, {
    op: 'powerDetails', source: 'replay', coverage: 'complete', title: '合成完成回调', detail: ''
  }, p).id
  const callback = await ask('为什么是 OrbitBus.sys？', 'B')
  assert.match(callback.answer, /完成回调指针.*未证明已调用/)
  assert(!callback.hypotheses.some((h) => h.verdict === 'supported'))
  p.layers[0]!.completionRoutine = mod.end
  p.devices.find((d) => d.moduleId === mod.id)!.driverStart = '0x12'
  const invalid = await ask('为什么是 OrbitBus.sys？', 'B')
  assert.doesNotMatch(invalid.answer, /回调|设备.*附加链/)
})

test('点名交接不跨不同阶段、不将重复文件视为独立复现，不为不适用的访问目标查询队列', async () => {
  const { file, ask } = await setup()
  const irrelevant = await ask('请检查 AsterFlt.sys 的访问目标')
  assert.equal(irrelevant.actions, 0)
  assert.match(irrelevant.answer, /不适用/)
  await ask('AsterFlt.sys 的反证')
  file.samples[2]!.waits!.value.phase = '另一个合成阶段'
  const different = await ask('AsterFlt.sys 的反证')
  assert.equal(different.actions, 0)
  assert.match(different.answer, /未对齐阶段/)
  assert.doesNotMatch(different.answer, /反驳两份都/)
  file.samples[2]!.file.sha256 = file.samples[1]!.file.sha256 = 'a'.repeat(64)
  const duplicate = await ask('AsterFlt.sys 的反证')
  assert.match(duplicate.answer, /不能当作独立复现/)
  assert.doesNotMatch(duplicate.answer, /反驳两份都/)
})

test('点名模块补符号前后只取对应记录，不能误用最近另一模块的核验', async () => {
  const { file, journal, ask } = await setup()
  const b = file.samples[1]!
  const other = journal.add('B', { op: 'verify', source: 'symbols', title: '', detail: '', coverage: 'complete' }, '')
  b.symbols.push({ ref: other.id, moduleId: 'm2', at: '', status: '', detail: '' })
  const subject = await ask('AsterFlt.sys 补符号后变了什么？', 'B')
  assert.match(subject.answer, /没有可对照的符号重载记录/)
  assert(!subject.refs.includes(other.id))
  const verified = await ask('OrbitBus.sys 补符号后变了什么？', 'B')
  assert.match(verified.answer, /通过了文件核验.*还没有对应的重载记录/)
  assert(verified.refs.includes(other.id))
})
