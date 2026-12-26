import { test } from 'node:test'
import assert from 'node:assert/strict'
import { addSample, Journal, newCase } from '../src/main/v2/journal'
import { actionKey } from '../src/main/v2/collector'
import { checkModelFacts } from '../src/main/v2/model-facts'
import { buildGraph } from '../src/shared/v2/graph'
import { findPeer, peerProjection, peerQuestion } from '../src/main/v2/access-peer'
import { revise } from '../src/main/v2/judgment'
import { nextLocal, interpret } from '../src/main/v2/reasoning'
import { preparePlan } from '../src/main/v2/planning'
import { peerFixture } from '../src/main/v2/lab-fixture.mjs'
import type { NativeModule } from '../src/shared/v2/native'
import type { Sample, Target, Turn } from '../src/shared/v2/case'

const goal = '以样本 A 为起点，按访问目标找对照'
const x = (n: bigint) => '0x' + n.toString(16)
const base = 0xffff900100000000n
function scene() {
  const file = newCase('合成定向对照')
  const journal = new Journal(file)
  function create(n: number, ipOffset: bigint, accessOffset: bigint | null) {
    const s = addSample(file, {
      path: '',
      name: 'sample',
      bytes: 512,
      modified: 1,
      stamp: '',
      sha256: String(n).repeat(64)
    })
    const log = (op: string) =>
      journal.add(
        s.id,
        { op, coverage: 'complete', source: op === 'hash' ? 'file' : 'dbgeng', title: '', detail: '' },
        {}
      ).id
    const local = base + BigInt(n) * 0x4000000n
    const addr = x(local + ipOffset)
    const m: NativeModule = {
      id: 'm0',
      index: 0,
      name: 'Peer.sys',
      loaded: true,
      base: x(local),
      end: x(local + 0x5000n),
      size: 0x5000,
      timestamp: 11,
      checksum: 22,
      version: '1.1',
      symbolState: 'deferred',
      symbolType: 'deferred',
      attempted: false
    }
    s.moduleCoverage = 'complete'
    s.actions.hash = log('hash')
    s.status = 'partial'
    s.open = {
      ref: log('open'),
      value: {
        code: 0x7e,
        dumpClass: 'triage',
        build: 123,
        loaded: 1,
        unloaded: 0,
        processors: 2,
        symbolPath: '',
        architecture: 'x64',
        args: ['0xffffffffc0000005', addr, '0x82', '0x43']
      }
    }
    s.modules = [m]
    s.moduleRefs.m0 = log('modules')
    s.fault = {
      ref: log('fault'),
      value: {
        ip: addr,
        savedIP: addr,
        mapping: 'unique',
        moduleId: m.id,
        rva: x(ipOffset),
        contextIP: 'match',
        exceptionRecord: 'match',
        exceptionAddress: addr,
        exceptionCode: '0xc0000005',
        accessStatus: 'verified',
        access: 'write',
        accessAddress: accessOffset !== null ? x(local + accessOffset) : '0x0'
      }
    }
    return s
  }
  const a = create(1, 0x150n, 0x200n),
    b = create(2, 0x200n, 0x150n),
    c = create(3, 0x150n, null)
  function probe(s: Sample) {
    const f = s.fault!.value
    const addr = BigInt(f.accessAddress!)
    const mapped = addr >= BigInt(s.modules[0]!.base) && addr < BigInt(s.modules[0]!.end)
    const ref = journal.add(
      s.id,
      { op: 'faultDetails', coverage: 'partial', source: 'dbgeng', title: '', detail: '' },
      {}
    ).id
    s.fault = {
      ref,
      value: {
        ...f,
        detailed: true,
        targetClass: addr === 0n ? 'zero' : addr < 65536n ? 'low' : 'kernel',
        targetMapping: mapped ? 'unique' : 'missing',
        targetModuleId: mapped ? 'm0' : undefined,
        targetPage: mapped ? 'unavailable' : 'not_checked'
      }
    }
    revise(file, '补查')
  }
  revise(file, '初查')
  const ask = (which: Target = 'A') => findPeer(file, file.samples, which)
  const turn: Turn = {
    scope: 'all',
    goal,
    actions: 0,
    calls: 0,
    steps: [],
    method: 'local',
    id: 't',
    at: '',
    strategy: 'D3',
    startVersion: 1,
    endVersion: 1,
    hypotheses: [],
    refs: [],
    answer: '',
    stop: '',
    elapsedMs: 0
  }
  return { a, b, c, file, journal, ask, turn, probe }
}

test('访问对照只接受明确起点，单份或缺失范围不扩大', () => {
  const { file, turn } = scene()
  assert.equal(peerQuestion('比较两次访问目标'), undefined)
  assert.equal(peerQuestion('从 c 按访问目标选择对照')?.id, 'C')
  assert.equal(peerQuestion('以样本 A 和样本 B 按访问目标找对照')?.id, undefined)
  for (const scope of ['A', 'BC'] as const) {
    assert.equal(nextLocal(file, { ...turn, scope }), undefined)
    assert.deepEqual(interpret(file, { ...turn, scope }).refs, [])
  }
  assert.equal(nextLocal(file, turn)?.action.sample, 'A')
})

test('目标到故障指令用各自映像相对位置，反向关系要有另一条本代实测证据', () => {
  const { file, turn, ask, a, b, probe } = scene()
  assert.notEqual(a.fault!.value.accessAddress, b.fault!.value.ip)
  assert.equal(peerProjection(file, a, b), undefined)
  assert.equal(ask().next, 'A')
  probe(a)
  assert.equal(ask().next, 'B')
  assert.equal(ask().hypothesis?.verdict, 'open')
  assert.equal(nextLocal(file, turn)?.action.sample, 'B')
  assert.equal(peerProjection(file, a, b)?.leftTargetAtRightIP, true)
  assert.equal(peerProjection(file, a, b)?.rightTargetAtLeftIP, undefined)
  probe(b)
  assert.equal(nextLocal(file, turn), undefined)
  const h = ask().hypothesis
  assert.equal(h?.verdict, 'supported')
  for (const s of [a, b])
    for (const r of [s.fault!.ref, s.moduleRefs.m0!, s.actions.hash!]) assert(h?.support.includes(r))
  assert.equal(peerProjection(file, b, a)?.leftTargetAtRightIP, true)
  assert.match(interpret(file, turn).answer, /不能证明调用关系/)
  assert.deepEqual(interpret(file, { ...turn, scope: 'AB' }).refs.sort(), h.support.sort())
})

test('会话重开和延迟加载后，访问目标、符号回答和跨样本对照认可同一模块凭据', () => {
  for (const op of ['module', 'modules', 'reload', 'session-module', 'session-reload', 'symbol-refresh']) {
    const { a, b, file, turn, probe } = scene()
    probe(a)
    const e = file.evidence.find(e => e.id === a.moduleRefs.m0)!
    e.op = op
    e.coverage = 'partial'
    const restored = structuredClone(file)
    const relation = peerProjection(restored, restored.samples[0]!, restored.samples[1]!)
    assert(buildGraph(restored, 'A', 'detail').edges.some(edge => edge.label === '访问目标落在' && edge.refs.includes(e.id)), op)
    assert.equal(relation?.leftTargetAtRightIP, true, op)
    assert.ok(relation?.refs.includes(e.id) && relation.refs.includes(b.moduleRefs.m0!))
    const request = (goal: string) => interpret(restored, { ...turn, scope: 'A', goal })
    const target = request('访问目标在哪')
    assert.match(target.answer, /落在 Peer\.sys 的已加载映像范围内/, op)
    const status = request('当前符号状态')
    assert.match(status.answer, /Peer\.sys · 延迟加载/, op)
    for (const reply of [status, target]) assert.ok(reply.refs.includes(e.id))
  }
})

test('查询、错误代次、错来源及重复凭据不能对访问位置、模块状态或跨样本关系背书', () => {
  for (const mode of ['lookup', 'symbol-attempt-reload', 'failed', 'old', 'other', 'source', 'duplicate']) {
    const { a, b, file, turn, probe } = scene()
    probe(a)
    const e = file.evidence.find(e => e.id === a.moduleRefs.m0)!
    if (mode === 'failed') e.coverage = 'failed'
    else if (mode === 'old') e.epoch--
    else if (mode === 'other') e.target = b.id
    else if (mode === 'source') e.source = 'replay'
    else if (mode === 'duplicate') file.evidence.push({ ...e })
    else e.op = mode
    assert.equal(peerProjection(file, a, b), undefined, mode)
    assert(!buildGraph(file, 'A', 'detail').nodes.some(n => n.kind === 'module' || n.kind === 'symbol'), mode)
    for (const goal of ['访问目标在哪', '当前符号状态']) {
      const reply = interpret(file, { ...turn, scope: 'A', goal })
      assert.doesNotMatch(reply.answer, /Peer\.sys/, mode)
      assert.ok(!reply.refs.includes(e.id), mode)
    }
  }
})

test('强制复读 fault 返回详查，冷启动后双索引仍支持目标对照、直接引用与模型核对', () => {
  const { file, a, turn, probe } = scene()
  probe(a)
  const ref = a.fault!.ref
  file.evidence.find(e => e.id === ref)!.op = 'fault'
  for (const op of ['fault', 'faultDetails'] as const) a.actions[actionKey({ sample: 'A', op })] = ref
  const restored = structuredClone(file)
  assert.equal(peerProjection(restored, restored.samples[0]!, restored.samples[1]!)?.leftTargetAtRightIP, true)
  const checks = checkModelFacts(restored, { ...turn, modelRefs: [ref], modelNote: 'A 访问了零地址。' }, new Set([ref]))
  assert.equal(checks[0]?.mismatch, true)
  assert.match(checks[0]!.observation, /目标 · 内核地址/)
  assert(buildGraph(restored, 'A', 'detail').edges.some(e => e.label === '访问目标落在' && e.refs.includes(ref)))
  assert.match(interpret(restored, { ...turn, scope: 'A', goal: '访问目标在哪' }).answer, /落在 Peer\.sys/)
})

test('普通 fault、索引只绑定其一或错绑旧记录，不能冒充访问目标详查', () => {
  for (const mode of ['none', 'fault', 'faultDetails', 'old', 'undetailed', 'basic']) {
    const { file, a, b, turn, probe } = scene()
    const old = a.fault!.ref
    probe(a)
    const ref = a.fault!.ref
    file.evidence.find(e => e.id === ref)!.op = 'fault'
    for (const op of ['fault', 'faultDetails'] as const) {
      if (mode === op || mode === 'undetailed' || mode === 'basic') a.actions[actionKey({ sample: 'A', op })] = ref
      if (mode === 'old') a.actions[actionKey({ sample: 'A', op })] = op === 'fault' ? ref : old
    }
    if (mode === 'undetailed') a.fault!.value.detailed = false
    if (mode === 'basic') file.evidence = file.evidence.map(e => e.id === ref ? { ...e, queryDetail: 'basic' } : e)
    const checks = checkModelFacts(file, { ...turn, modelRefs: [ref], modelNote: 'A 访问了零地址。' }, new Set([ref]))
    assert.equal(checks[0]?.observation, '访问操作 · 写', mode)
    assert(!peerProjection(file, a, b)?.leftTargetAtRightIP, mode)
    const graph = buildGraph(file, 'A', 'detail')
    assert(graph.edges.some(e => e.label === '地址落在'), mode)
    assert(!graph.edges.some(e => e.label === '访问目标落在'), mode)
    assert(!graph.nodes.some(n => /目标字节/.test(n.detail)), mode)
    assert.doesNotMatch(interpret(file, { ...turn, scope: 'A', goal: '访问目标在哪' }).answer, /落在 Peer\.sys/, mode)
  }
})

test('反向映像身份不可核对不能判为反例', () => {
  const { a, b, probe, ask } = scene()
  // B 的对照指令仍能相互印证。只有 B 的访问目标所在的第二份映像缺少身份。
  const image = { ...b.modules[0]!, id: 'm1', index: 1, timestamp: 0, base: x(base), end: x(base + 0x5000n) }
  b.modules.push(image)
  b.moduleRefs.m1 = b.moduleRefs.m0!
  b.fault!.value.accessAddress = x(base + 0x150n)
  probe(a)
  probe(b)
  Object.assign(b.fault!.value, { targetMapping: 'unique', targetModuleId: 'm1', targetPage: 'unavailable' })
  assert.equal(ask().hypothesis?.verdict, 'blocked')
  assert.deepEqual(ask().hypothesis?.against, [])
})

test('不同低地址是反例，不能将所有低地址归为同一个零指针', () => {
  const { a, c, probe, ask } = scene()
  a.fault!.value.accessAddress = '0x18'
  probe(a)
  assert.equal(ask().next, 'C')
  probe(c)
  const h = ask().hypothesis
  assert.equal(h?.verdict, 'challenged')
  assert(h?.against.includes(c.fault!.ref))
  assert.deepEqual(h?.support, [])
  assert.equal(ask().next, undefined)
})

test('同位置多份非重复对照并列时要求缩小范围；字节重复只算一次', () => {
  const { a, b, c, probe, ask, file } = scene()
  b.fault!.value.rva = c.fault!.value.rva
  const addr = x(BigInt(b.modules[0]!.base) + BigInt(b.fault!.value.rva!))
  Object.assign(b.fault!.value, { ip: addr, savedIP: addr, exceptionAddress: addr })
  b.open!.value.args[1] = addr
  a.fault!.value.accessAddress = '0x0'
  probe(a)
  assert.equal(ask().next, undefined)
  assert.match(ask().lines.join(''), /多个对照/)
  assert.equal(findPeer(file, [a, c], 'A').next, 'C')
  c.file.sha256 = b.file.sha256
  assert.equal(ask().next, 'B')
  b.file.sha256 = c.file.sha256 = a.file.sha256
  assert.equal(ask().next, undefined)
})

test('不满足映像标识、页范围、位置、内容、代次或权限条件时不选样', () => {
  const invalid: ((s: Sample) => void)[] = [
    (s) => s.modules[0]!.size--,
    (s) => s.modules[0]!.checksum++,
    (s) => (s.modules[0]!.timestamp = 0),
    (s) => (s.modules[0]!.version = '1.2'),
    (s) => (s.modules[0]!.name = 'Else.sys'),
    (s) => s.modules.push({ ...s.modules[0]!, id: 'm1' }),
    (s) => (s.fault!.value.rva = '0x1'),
    (s) => (s.fault!.value.exceptionRecord = 'missing'),
    (s) => (s.fault!.value.contextIP = 'mismatch'),
    (s) => (s.fault!.value.savedIP = '0x0'),
    (s) => (s.actions.hash = 'missing'),
    (s) => s.epoch++,
    (s) => (s.symbolSnapshot = { ref: 'E000', reason: 'revoked' }),
    (s) => (s.moduleCoverage = 'partial'),
    (s) => (s.file.sha256 = '')
  ]
  for (const change of invalid) {
    const { a, b, probe, ask } = scene()
    probe(a)
    change(b)
    assert.equal(ask().next, undefined, String(change))
  }
  const { a, b, file, probe, ask } = scene()
  probe(a)
  file.evidence.find((e) => e.id === a.fault!.ref)!.source = 'manual'
  assert.equal(peerProjection(file, a, b), undefined)
  assert.equal(ask().next, undefined)
})

test('未授权问题原文时切换起点不改变模型请求。已核对的关系仅投影布尔值和引用', () => {
  const { file, turn, a, b, probe } = scene()
  probe(a)
  const make = (goal: string) =>
    preparePlan(file, { ...turn, goal, scope: 'AB' }, { names: false, versions: false, question: false }, false, 8)
  const p = make(goal),
    q = make(goal.replace(' A ', ' B '))
  assert.deepEqual(p.request, q.request)
  const relation = JSON.parse(p.request.user).pairs[0].access
  assert.equal(relation.leftTargetAtRightIP, true)
  assert.equal(relation.rightTargetAtLeftIP, undefined)
  for (const r of [a.fault!.ref, b.fault!.ref, a.moduleRefs.m0, b.moduleRefs.m0]) assert(relation.refs.includes(r))
  assert.doesNotMatch(p.request.user, /0xffff|Peer\.sys|accessAddress|0x200|按访问目标找对照|起点/)
})

test('三组二进制仅 A 的两个异常记录目标字段不同，对照不是其副本', () => {
  const zero = peerFixture('null')
  for (const role of ['image', 'captured'] as const) {
    const sample = peerFixture(role)
    assert.notDeepEqual(sample, zero)
    for (const at of [0xf28, 0x17128]) sample.fill(0, at, at + 8)
    assert.deepEqual(sample, zero)
  }
  for (const role of ['same-site', 'relocated'] as const) assert.notDeepEqual(peerFixture(role), zero)
})
