import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { fresh, practice } from '../scripts/v2-harness'
import { Investigator } from '../src/main/v2/agent'
import { addSample, Journal, newCase } from '../src/main/v2/journal'
import { revise } from '../src/main/v2/judgment'
import type { CaseFile, Scope } from '../src/shared/v2/case'
import type { NativeFrame, NativeModule } from '../src/shared/v2/native'
import { buildGraph, type EvidenceGraph } from '../src/shared/v2/graph'

function verify(file: CaseFile, scope: Scope, graph: EvidenceGraph) {
  const ids = new Set<string>()
  const nodes = new Map(graph.nodes.map(n => [n.id, n]))
  const evidence = new Map(file.evidence.map(row => [row.id, row]))
  for (const item of [...graph.nodes, ...graph.edges]) {
    assert.match(item.id, /^[a-zA-Z][a-zA-Z0-9_-]*$/)
    assert(!ids.has(item.id), 'ID 重复 ' + item.id)
    ids.add(item.id)
    assert(item.detail.trim() && item.refs.length)
    assert.deepEqual(item.refs, [...new Set(item.refs)])
    for (const id of item.refs) {
      const row = evidence.get(id)
      assert(row)
      if (scope !== 'all') assert.equal(row.target, scope)
      if ('target' in item && item.target !== 'all') assert.equal(row.target, item.target)
    }
  }
  for (const n of graph.nodes) {
    if (scope !== 'all') assert.equal(n.target, scope)
    assert(n.title.trim() && n.subtitle.trim() && n.column >= 0 && n.column <= 4)
    if (n.column) assert(graph.edges.some(e => e.to === n.id), '缺少入边 ' + n.id)
  }
  for (const e of graph.edges) {
    const from = nodes.get(e.from), to = nodes.get(e.to)
    assert(from && to && from !== to && e.label)
    if (from.target !== to.target) {
      assert.equal(to.target, 'all')
      assert(['comparison', 'hypothesis'].includes(to.kind))
    }
    assert(!['调用', '导致', '根因'].some(word => e.label.includes(word)))
    assert(!(from.kind === 'frame' && to.kind === 'frame'))
  }
}

for (const [branch, level] of [['counterexample', 'conflict'], ['similar', 'hypothesis'], ['partial', 'missing']] as const) {
  test('三份样本 · ' + branch + '，交接状态影响对照判断，跨机同地址不合并', async () => {
    const { collector, file } = await practice(branch)
    const a = file.samples[0]!, b = file.samples[1]!
    b.power!.value.irp = a.power!.value.irp
    b.open!.value.args[3] = a.open!.value.args[3]!
    const before = buildGraph(file, 'all', 'focus')
    assert.equal(before.nodes.find(n => n.kind === 'comparison' && n.title === 'B / C')?.level, 'link')
    await new Investigator(collector).ask({ goal: '寻找反证', method: 'local', scope: 'all', strategy: 'D3' }, fresh())
    const snapshot = structuredClone(file)
    const graph = buildGraph(file, 'all', 'focus')
    assert.deepEqual(file, snapshot)
    assert.deepEqual(buildGraph(file, 'all', 'focus'), graph)
    verify(file, 'all', graph)
    assert(graph.nodes.length >= 9 && graph.nodes.length <= 16)
    assert.equal(graph.nodes.filter(n => n.kind === 'irp').length, 3)
    assert.equal(graph.nodes.filter(n => n.title === 'AsterFlt.sys').length, 3)
    const pair = graph.nodes.find(n => n.kind === 'comparison' && n.title === 'B / C')!
    assert.equal(pair.level, level)
    const links = graph.edges.filter(e => e.to === pair.id)
    assert.equal(links.length, 2)
    for (const id of ['B', 'C']) {
      const sample = file.samples.find(s => s.id === id)!
      assert(pair.refs.includes(sample.waits!.ref))
      assert(links.some(e => e.refs.includes(sample.waits!.ref)))
    }
    const unknown = graph.nodes.find(n => n.target === 'A' && n.kind === 'queue')!
    assert.equal(unknown.level, 'missing')
    assert(!unknown.title.includes('排队'))
    const detailed = buildGraph(file, 'all', 'detail')
    verify(file, 'all', detailed)
    assert(detailed.nodes.length >= graph.nodes.length && detailed.nodes.length <= 48)
    assert(graph.omitted && graph.omitted > 0)
  })
}

test('单样本聚焦与详细模式不跨范围，人工标注待复核，设备附加关系不变成 IRP 调用', async () => {
  const { collector, file } = await practice()
  await collector.run({ sample: 'B', op: 'wait' }, '核对交接', fresh())
  const s = file.samples[1]!
  const waits = s.waits!
  waits.value.origin = 'manual'
  file.evidence.find(e => e.id === waits.ref)!.source = 'manual'
  const m = s.modules.find(x => x.name === 'HorizonHid.sys')!
  s.power!.value.devices = [...s.power!.value.devices, {
    index: 4, current: false, module: m.name, moduleId: m.id, device: '0x12345', driverStart: m.base
  }]
  revise(file, '追加设备证据')
  await new Investigator(collector).ask({ goal: '为什么这样判断', method: 'local', scope: 'B', strategy: 'D3' }, fresh())
  const focus = buildGraph(file, 'B', 'focus')
  verify(file, 'B', focus)
  assert(focus.nodes.length >= 5 && focus.nodes.length <= 11)
  assert.equal(focus.nodes.find(n => n.kind === 'queue')?.level, 'link')
  assert(focus.nodes.some(n => n.kind === 'hypothesis' && n.level === 'hypothesis'))
  const graph = buildGraph(file, 'B', 'detail')
  verify(file, 'B', graph)
  const device = graph.nodes.find(n => n.kind === 'device' && n.subtitle === '0x12345')!
  const irp = graph.nodes.find(n => n.kind === 'irp')!
  assert(device && irp)
  assert(!graph.edges.some(e => e.from === irp.id && e.to === device.id))
  assert(graph.edges.some(e => e.to === device.id && e.label === '设备链成员'))
})

function faultCase() {
  const file = newCase('合成异常')
  const sample = addSample(file, { name: '原件不进入图.dmp', path: '私有路径', bytes: 0, sha256: '', stamp: '', modified: 0 })
  const journal = new Journal(file)
  const evidence = (op: string) => journal.add('A', {
    op, source: 'dbgeng', title: '私有标题', detail: '<script>do-not-render</script>', coverage: 'complete'
  }, { op }).id
  sample.status = 'ready'
  const ip = '0xfffffd1234567001'
  sample.open = { ref: evidence('open'), value: {
    code: 0x7e, args: ['0xC0000005', ip, '0x7000', '0x8000'], architecture: 'x64', build: 26100,
    processors: 1, loaded: 1, unloaded: 0, symbolPath: '私有路径', dumpClass: 'Kernel'
  } }
  const m: NativeModule = {
    id: 'm0', index: 0, base: '0xfffffd1234567000', end: '0xfffffd1234567003', size: 3, name: 'Synthetic.sys',
    checksum: 1, timestamp: 1, loaded: true, attempted: true, symbolType: 'pdb', symbolState: 'mismatch',
    pdbName: 'Synthetic.pdb', pdbPath: '私有路径'
  }
  sample.modules = [m]
  sample.moduleRefs[m.id] = evidence('modules')
  sample.moduleCoverage = 'complete'
  sample.fault = { ref: evidence('fault'), value: {
    ip, moduleId: m.id, mapping: 'unique', contextIP: 'mismatch', savedIP: '0xfffffd1234567002',
    exceptionRecord: 'match', access: 'read', accessAddress: '0x0'
  } }
  revise(file, '合成现场')
  return { file, sample, m, evidence }
}

test('保留 64 位地址、零地址访问、现场冲突和符号不匹配，禁止把歧义与边界外地址挂到模块', () => {
  const { file, sample, m } = faultCase()
  const graph = buildGraph(file, 'A', 'focus')
  verify(file, 'A', graph)
  assert(graph.nodes.some(n => n.kind === 'exception' && n.level === 'conflict'))
  assert(graph.nodes.some(n => n.kind === 'symbol' && n.level === 'conflict'))
  assert(graph.nodes.some(n => n.kind === 'memory' && n.subtitle === '0x0'))
  assert(graph.edges.some(e => e.label === '地址落在' && e.refs.includes(sample.moduleRefs[m.id]!)))
  assert(!/私有路径|do-not-render|原件不进入图/.test(JSON.stringify(graph)))
  sample.fault!.value.ip = m.end
  assert(!buildGraph(file, 'A', 'detail').nodes.some(n => n.kind === 'module'))
  sample.fault!.value.ip = m.base
  sample.fault!.value.mapping = 'ambiguous'
  assert(!buildGraph(file, 'A', 'detail').nodes.some(n => n.kind === 'module'))
  sample.fault!.value.mapping = 'unique'
  sample.modules.push({ ...m, id: 'm1' })
  assert(!buildGraph(file, 'A', 'detail').nodes.some(n => n.kind === 'module'))
})

test('图谱和调查摘要同样拒绝清单截断、RVA 冲突、损坏的映像范围及重复模块编号', () => {
  for (const mode of ['partial', 'rva', 'size', 'duplicate']) {
    const { file, sample, m } = faultCase()
    if (mode === 'partial') sample.moduleCoverage = 'partial'
    if (mode === 'rva') sample.fault!.value.rva = '0x10000'
    if (mode === 'size') m.size++
    if (mode === 'duplicate') sample.modules.push({ ...m, base: '0x1000', end: '0x1003' })
    const graph = buildGraph(file, 'A', 'detail')
    assert(graph.nodes.some(n => n.kind === 'exception'), mode)
    assert(!graph.edges.some(e => e.label === '地址落在'), mode)
    assert(!revise(file, mode).findings[0]!.candidates.some(c => c.moduleId === m.id), mode)
  }
})

test('0x9F / 4 显示持锁线程和进程，仅绑定对应实例，绝不画成受阻 IRP', () => {
  const { file, sample, evidence } = faultCase()
  delete sample.fault
  sample.open!.value.code = 0x9f
  sample.open!.value.args = ['0x4', '0x10', '0x123', '0xabc']
  sample.power = { ref: evidence('power'), value: {
    subtype: 4, blockedThread: '0x123', threadId: 'g1:t1', layers: [], devices: [], triageVerified: true
  } }
  const ref = evidence('threads')
  sample.threads = { ref, value: {
    threads: [{ id: 'g1:t1', address: '0x123', current: false, process: '0x456', pid: '0x4' }],
    total: 1, scope: 'process_list', offset: 0, nextOffset: null
  } }
  sample.threadRefs = { 'g1:t1': ref }
  sample.threadInstance = 'new'
  const stale = evidence('stack')
  file.evidence.at(-1)!.instance = 'old'
  sample.stacks = [{ ref: stale, value: { threadId: 't1', frames: [], truncated: false, contextRestored: true } }]
  revise(file, '核验锁主')
  const graph = buildGraph(file, 'A', 'detail')
  verify(file, 'A', graph)
  assert(graph.nodes.some(n => n.kind === 'thread' && n.title.includes('持锁') && n.refs.includes(ref)))
  assert(graph.nodes.some(n => n.kind === 'process'))
  assert(!graph.nodes.some(n => n.kind === 'irp' || n.refs.includes(stale)))
  sample.power.value.blockedThread = '0x999'
  const conflict = buildGraph(file, 'A', 'detail')
  assert(conflict.nodes.some(n => n.level === 'conflict'))
  assert(!conflict.nodes.some(n => n.title.includes('持锁')))
})

test('长栈有显示上限与截断说明，无孤立节点，不虚构相邻调用关系', () => {
  const { file, sample, m, evidence } = faultCase()
  const frames: NativeFrame[] = Array.from({ length: 128 }, (_, index) => ({
    index, ip: m.base, moduleId: m.id, stack: '0x1234', returnAddress: '0x1235', mapping: 'unique'
  }))
  for (const threadId of ['current', 'exception']) {
    sample.stacks.push({ ref: evidence('stack'), value: { threadId, frames, truncated: true, contextRestored: true } })
  }
  const graph = buildGraph(file, 'A', 'detail')
  verify(file, 'A', graph)
  assert(graph.nodes.length <= 32 && (graph.omitted ?? 0) > 150)
  assert(graph.nodes.some(n => n.kind === 'frame'))
  assert(graph.nodes.some(n => n.title === '栈已截断' && n.level === 'missing'))
})

test('不接受重复、跨样本、过期或无引用的事实与假说，失败现场只保留失败记录', async () => {
  const { file, collector } = await practice()
  await new Investigator(collector).ask({ goal: '反证', method: 'local', scope: 'all', strategy: 'D3' }, fresh())
  const h = file.turns.at(-1)!.hypotheses.at(-1)!
  file.turns.at(-1)!.hypotheses = [
    { ...h, support: [], against: [] }, { ...h, support: ['E9999'], against: [] }
  ]
  assert(!buildGraph(file, 'all', 'detail').nodes.some(n => n.kind === 'hypothesis'))
  const a = file.samples[0]!
  a.power!.ref = file.samples[1]!.power!.ref
  const graph = buildGraph(file, 'A', 'detail')
  verify(file, 'A', graph)
  assert(!graph.nodes.some(n => n.kind === 'irp'))
  a.epoch++
  assert.deepEqual(buildGraph(file, 'A', 'detail').nodes, [])
  a.epoch--
  const entry = file.evidence.find(e => e.id === a.open!.ref)!
  entry.coverage = 'failed'
  assert.deepEqual(buildGraph(file, 'A', 'focus').nodes.map(n => n.level), ['missing'])
  file.evidence.push({ ...entry })
  assert.deepEqual(buildGraph(file, 'A', 'focus').nodes, [])
})
