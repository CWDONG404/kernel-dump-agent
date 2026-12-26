import assert from 'node:assert/strict'
import test from 'node:test'
import { practice } from '../scripts/v2-harness'
import { revise } from '../src/main/v2/judgment'
import { Journal } from '../src/main/v2/journal'
import { project } from '../src/main/v2/reports/projection'
import { buildGraph } from '../src/shared/v2/graph'
import { exceptionName, pnpTimeout, stopException } from '../src/shared/v2/scene'

test('只对 PnP 同步超时解释第 2 参数，不能把设备指针或格式异常值换算为秒', async () => {
  const { s } = await setup()
  const open = s.open!.value
  open.args[1] = '0x0000000000000258'
  assert.equal(pnpTimeout(s), undefined)
  open.args[0] = '0x04'
  assert.equal(pnpTimeout(s), '600 秒')
  open.code = 0x7e
  assert.equal(pnpTimeout(s), undefined)
  open.code = 0x9f
  open.args[1] = '600'
  assert.equal(pnpTimeout(s), undefined)
})

test('异常名称只接受已知的完整状态码或正确符号扩展，不能将指针尾部误认成异常', async () => {
  assert.equal(exceptionName('0xffffffffc0000096')?.name, 'STATUS_PRIVILEGED_INSTRUCTION')
  assert.equal(exceptionName('0xC0000005')?.title, '内存访问违规')
  assert.equal(exceptionName('0x0000000080000003')?.name, 'STATUS_BREAKPOINT')
  for (const value of ['0xffffa000c0000005', '0x4', '0x12345678', 'c0000096', ''])
    assert.equal(exceptionName(value), undefined)
  const { s } = await setup()
  s.open!.value.args[0] = '0xc0000005'
  assert.equal(stopException(s), undefined)
  s.open!.value.code = 0x7e
  assert.equal(stopException(s)?.name, 'STATUS_ACCESS_VIOLATION')
})

async function setup() {
  const { file } = await practice()
  const s = file.samples[1]!
  return {
    s,
    faultRef: () => new Journal(file).add(s.id, {
      op: 'fault', source: 'replay', coverage: 'complete', title: '合成异常记录', detail: ''
    }, {}).id,
    view() {
      revise(file, '演练输入')
      return { summary: project(file).samples[1]!, graph: buildGraph(file, 'B', 'detail') }
    }
  }
}

test('报告和图谱将仅与第 3 参数同址的线程同已核验锁主分开', async () => {
  const { s, view } = await setup()
  const addr = '0xffff840000002800'
  s.open!.value.args = ['0x4', '0x258', addr, '0xffff840000002700']
  s.power!.value = {
    subtype: 4,
    blockedThread: addr,
    triageVerified: true,
    threadObject: 'unavailable',
    layers: [],
    devices: []
  }
  const one = view()
  assert(!one.graph.nodes.some((n) => n.title === 'PnP 持锁线程'))
  const missing = one.graph.nodes.find((n) => n.level === 'missing' && n.title.includes('线程对象'))
  assert(missing && missing.refs.includes(s.power!.ref))
  assert.match(one.summary.gaps, /线程对象/)
  s.power!.value.threadObject = 'verified'
  const checked = view()
  assert(checked.graph.nodes.some((n) => n.title === 'PnP 持锁线程'))
  assert.match(checked.summary.facts, /已核验.*线程对象/)
  assert.match(checked.summary.gaps, /持锁线程栈/)
})
test('PDO 链上的未见、缺页与已印证在报告和带编号的图谱上含义不同', async () => {
  const { s, view } = await setup()
  const p = s.power!.value
  p.devices = [{ ...p.layers.at(-1)!, index: 0, current: false }]
  for (const status of ['not_seen', 'incomplete', 'matched'] as const) {
    if (status === 'matched') p.devices.push({ ...p.layers[0]!, index: 1, current: true })
    p.pdoCheck = status
    const { summary, graph } = view()
    const node = graph.nodes.find((n) => n.title.includes('PDO') && n.refs.includes(s.power!.ref))
    assert.ok(node)
    assert.equal(node.level, status === 'matched' ? 'fact' : status === 'incomplete' ? 'missing' : 'conflict')
    assert.match(
      status === 'matched' ? summary.facts : summary.gaps,
      status === 'matched' ? /PDO.*印证/ : status === 'not_seen' ? /PDO.*未见/ : /PDO.*未能完整/
    )
  }
})
test('0x7E 访问违规信息不全时，不能依靠冲突的残留字段声明访问类型', async () => {
  const { s, view, faultRef } = await setup()
  const ref = faultRef()
  delete s.power
  const ip = s.modules[1]!.base
  s.open!.value.code = 0x7e
  s.open!.value.args = ['0xffffffffc0000005', ip, '0x2100', '0x2200']
  s.fault = {
    ref,
    value: {
      ip,
      mapping: 'unique',
      moduleId: 'm1',
      exceptionCode: '0xc0000005',
      exceptionRecord: 'match',
      exceptionAddress: ip,
      contextIP: 'match',
      savedIP: ip,
      accessStatus: 'unknown_operation',
      access: 'read',
      accessAddress: '0x0'
    }
  }
  const { graph, summary } = view()
  assert.match(summary.gaps, /访问类型.*未核实/)
  assert.doesNotMatch(summary.facts, /访问类型为读/)
  assert(!graph.nodes.some((n) => n.kind === 'memory' && n.level === 'fact'))
  assert(graph.nodes.some((n) => n.title.includes('访问参数') && n.level === 'missing'))
})
test('零地址执行保留异常和上下文的正向事实，不暗示故障目标是当前栈的模块', async () => {
  const { s, view, faultRef } = await setup()
  const ref = faultRef()
  delete s.power
  s.open!.value.code = 0x7e
  s.open!.value.args = ['0xffffffffc0000005', '0x0', '0x2100', '0x2200']
  s.fault = {
    ref,
    value: {
      ip: '0x0',
      mapping: 'missing',
      exceptionCode: '0xc0000005',
      exceptionRecord: 'match',
      exceptionAddress: '0x0',
      contextIP: 'match',
      savedIP: '0x0',
      accessStatus: 'verified',
      nullExecution: true,
      access: 'execute',
      accessAddress: '0x0'
    }
  }
  const { graph, summary } = view()
  assert.match(summary.facts, /零地址执行/)
  assert.match(summary.gaps, /调用方/)
  const node = graph.nodes.find((n) => n.kind === 'exception')
  assert.ok(node)
  assert.ok(node.title.includes('零地址执行') && node.level === 'fact')
  assert(!graph.edges.some((e) => e.from === node.id && e.label === '地址落在'))
})
