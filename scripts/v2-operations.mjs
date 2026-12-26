// 独立端到端验收。仅打开本脚本生成的合成转储。--public-cache 只读项目已准备的 22621 缓存。
// 在真实回环 HTTP 服务中使用确定性选项规则，没有外部模型或密钥，不用于比较模型准确率。
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { basename, dirname, join, resolve } from 'node:path'
import { after, test } from 'node:test'
import { register } from 'tsx/esm/api'
import { faultAccessFixture, powerFixture } from './v2-native-fixture.mjs'

const unregister = register()
const { Investigator } = await import('../src/main/v2/agent.ts')
const { EnginePool } = await import('../src/main/v2/bridge.ts')
const { Collector, allowed } = await import('../src/main/v2/collector.ts')
const { inspect } = await import('../src/main/v2/files.ts')
const { newCase, addSample, Journal } = await import('../src/main/v2/journal.ts')
const { ModelGateway } = await import('../src/main/v2/models/index.ts')
const { project } = await import('../src/main/v2/reports/projection.ts')
const { current } = await import('../src/shared/v2/case.ts')
const { buildGraph } = await import('../src/shared/v2/graph.ts')

const root = resolve('.tmp')
mkdirSync(root, { recursive: true })
const dir = mkdtempSync(join(root, 'v2-operation-check-'))
const exe = resolve('resources/native/dump-engine.exe')
const modern = resolve('.tmp/v2-public-22621')
const legacy = !existsSync(join(modern, 'ntoskrnl.exe', 'C90790D61047000', 'ntoskrnl.exe'))
const symbolPath = legacy ? resolve('.tmp/public-check/cache') : modern
const fresh = () => new AbortController().signal
const grant = { fields: { names: false, versions: false, question: false }, requests: 3, bytes: 72000, pause: true }
const privateText = /ExampleIO|ntoskrnl|ntkrnlmp|\.dmp|\.pdb|0xffff|22621|TRACE_PRIVATE|requestThread|blockedThread|completionRoutine|accessAddress|\.tmp/i
after(async () => {
  await unregister()
  assert.equal(dirname(resolve(dir)), root)
  assert.match(basename(dir), /^v2-operation-check-/)
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
})

async function scene(t, fixtures, symbols = false) {
  const workspace = mkdtempSync(join(dir, 'case-'))
  const pool = new EnginePool({ exe, scratch: workspace })
  t.after(() => pool.close())
  const file = newCase('TRACE_PRIVATE')
  for (const [i, bytes] of fixtures.entries()) {
    const path = join(workspace, 'TRACE_PRIVATE_' + i + '.dmp')
    writeFileSync(path, bytes)
    const sample = addSample(file, await inspect(path))
    if (symbols) sample.roots = [symbolPath]
    t.after(() => assert.ok(readFileSync(path).equals(bytes)))
  }
  const journal = new Journal(file)
  const collector = new Collector(journal, { pool })
  await collector.initial(file.samples, fresh())
  for (const s of file.samples) {
    assert.ok(s.open, s.error)
    assert.equal(s.moduleCoverage, 'complete', s.error)
    if (symbols) {
      await collector.resymbol(s, ['m0'], fresh(), '核验公开缓存中的内核类型')
      assert.equal(s.modules[0].symbolState, 'matched', s.modules[0].reason)
    }
  }
  return { file, journal, collector, pool, workspace }
}

// 只检查服务是否能够从匿名请求中选出本轮新增的操作。绝不把是否匹配此规则当作模型表现。
function select(packet) {
  const checks = packet.choices.filter(row => row.actions.length && row.actions.every(a =>
    a.op === 'powerDetails' || a.op === 'faultDetails'))
  const candidate = checks.sort((a, b) => b.actions.length - a.actions.length)[0]
  return {
    hypothesis: '两个现场是否具有可对齐的操作条件仍待复核。',
    test: '对照访问目标或电源操作的独立记录。',
    select: candidate ? [candidate.id] : [],
    refs: packet.samples.map(s => s.power?.ref ?? s.fault?.ref ?? s.ref),
    interpretation: '区分两份现场，仍需对照复现。'
  }
}

async function loopback(t, workspace) {
  const bodies = [], previews = [], packets = [], errors = []
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.method, 'POST')
      assert.equal(request.url, '/v1/chat/completions')
      assert.equal(request.headers.authorization, undefined)
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const body = Buffer.concat(chunks).toString('utf8')
      const input = JSON.parse(body)
      const fn = input.tools?.[0]?.function
      const schema = fn?.parameters ?? input.response_format?.json_schema?.schema
      const check = schema?.properties?.check?.enum[0]
      let value = check ? { check } : 'OK'
      if (fn?.name === 'submit_plan') {
        assert.doesNotMatch(body, privateText)
        const packet = JSON.parse(input.messages[1].content)
        assert.equal(packet.source, 'local')
        bodies.push(body)
        packets.push(packet)
        value = select(packet)
      }
      const message = fn ? { role: 'assistant', tool_calls: [
        { type: 'function', function: { name: fn.name, arguments: JSON.stringify(value) } }
      ] } : { role: 'assistant', content: typeof value === 'string' ? value : JSON.stringify(value) }
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify({ choices: [{ message, finish_reason: fn ? 'tool_calls' : 'stop' }] }))
    } catch (error) {
      errors.push(error)
      response.writeHead(400)
      response.end()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const address = server.address()
  assert.equal(address.address, '127.0.0.1')
  const baseUrl = 'http://127.0.0.1:' + address.port + '/v1'
  const model = new ModelGateway({ directory: workspace })
  await model.saveSettings({ provider:'lmstudio', model:'synthetic-operation-check', protocol:'chat', timeoutMs:5000, baseUrl })
  const verified = await model.testConnection()
  assert.equal(verified.capabilities.tools, true)
  return {
    packets, hooks: { model, consent: async p => { previews.push(p.payload); return true } },
    verify(file, journal) {
      assert.deepEqual(errors, [])
      assert.deepEqual(previews, bodies)
      assert.deepEqual(file.sends.map(e => journal.raw(e.ref)), bodies)
      assert.ok(file.sends.every(e => e.status === 'completed' && e.request.bodySha256 === e.receipt.bodySha256))
    }
  }
}

async function investigate(t, scene, mode) {
  const { collector, file, journal, workspace } = scene
  const model = mode === 'local' ? undefined : await loopback(t, workspace)
  const agent = new Investigator(collector, model?.hooks)
  const turn = await agent.ask({
    method: model ? 'model' : 'local', scope: 'all', strategy: model ? mode : 'D3',
    grant: model ? grant : undefined, goal: '比较共同机制，TRACE_PRIVATE'
  }, fresh())
  model?.verify(file, journal)
  assert.ok(!turn.steps.some(step => step.source === 'denied'), turn.stop)
  assert.equal(turn.calls, mode === 'B+' ? 2 : mode === 'D3' ? 3 : 0, turn.stop)
  const ops = turn.steps.filter(step => step.action?.op.endsWith('Details'))
  assert.equal(ops.length, 2, turn.stop)
  assert.deepEqual(ops.map(step => step.sample).sort(), ['A','B'])
  for (const op of ops) {
    const row = file.evidence.find(e => e.id === op.refs[0])
    assert.equal(row.source, 'dbgeng')
    assert.ok(row.replaces)
    assert.ok(current(file).pairs[0].refs.includes(row.id))
    const { command, response } = JSON.parse(journal.raw(row.id))
    assert.deepEqual(command, { op: op.action.op.replace('Details',''), detail:'operation' })
    assert.equal(response.data.detailed, true)
    assert.equal(response.ok, true)
  }
  assert.doesNotMatch(JSON.stringify(project(file)), privateText)
  t.diagnostic(mode + ' · 规划 ' + turn.calls + ' 次 · 追加 ' + turn.actions + ' 项 · ' + turn.bytes + ' B')
  return { turn, packets: model?.packets }
}

for (const mode of ['local', 'B+', 'D3']) {
  test('0x7E · 同一指令位置与不同访问目标，独立核验和匿名投影 · ' + mode, async t => {
    const ctx = await scene(t, [faultAccessFixture('image'), faultAccessFixture('null')])
    const { file, pool, collector } = ctx
    const [a, b] = file.samples
    assert.equal(current(file).pairs[0].kind, 'similar')
    assert.equal(a.fault.value.targetClass, undefined)
    assert.throws(() => allowed(a, { op:'faultDetails', sample:'A', address:'0x1' }, false))
    pool.close('A')
    const { turn, packets } = await investigate(t, ctx, mode)
    assert.equal(turn.actions, 2)
    assert.equal(turn.hypotheses.find(h => h.id === 'AA').verdict, 'supported')
    assert.equal(turn.hypotheses.find(h => h.id === 'AB').verdict, 'challenged')
    assert.equal(current(file).pairs[0].kind, 'similar')
    assert.match(current(file).pairs[0].reason, /访问目标存在差异/)
    assert.equal(a.fault.value.targetModuleId, 'm0')
    assert.equal(b.fault.value.targetClass, 'zero')
    assert.equal(a.fault.value.targetPage, 'unavailable')
    const graph = buildGraph(file, 'A', 'detail')
    assert.ok(graph.edges.some(e => e.label === '访问目标落在' && e.to.endsWith('module-m0') && e.refs.includes(a.fault.ref)))
    assert.ok(graph.edges.some(e => e.label === '地址落在' && e.to.endsWith('module-m1')))
    assert.match(project(file).samples[0].gaps, /目标字节不可读/)
    if (packets) {
      assert.equal(packets[0].samples[0].fault.targetClass, undefined)
      const last = packets.at(-1)
      assert.equal(last.pairs[0].fault.rvaAligned, true)
      assert.equal(last.pairs[0].fault.targetClassAligned, false)
      assert.equal(last.samples[0].fault.targetByte, 'unavailable')
      assert.notEqual(last.samples[0].fault.targetModule, last.samples[0].fault.module)
    }
    const before = file.evidence.length
    const cached = await collector.run({sample:'A',op:'fault'}, '复用更完整的记录', fresh())
    assert.equal(cached.source, 'existing')
    assert.deepEqual(cached.refs, [a.fault.ref])
    assert.equal(file.evidence.length, before)
  })
}

if (process.argv.includes('--public-cache')) {
  for (const mode of ['local', 'B+', 'D3']) {
    test('0x9F/3 · 同路径初查相似，追加 D3 与 D0 后暂缓合查 · ' + mode, async t => {
      const ctx = await scene(t, [powerFixture('power', legacy), powerFixture('resume', legacy)], true)
      const { file, pool, collector } = ctx
      const [a, b] = file.samples
      assert.equal(current(file).pairs[0].kind, 'similar')
      assert.equal(a.power.value.layers[0].targetState, undefined)
      assert.equal(b.power.value.layers[0].targetState, undefined)
      assert.throws(() => allowed(a, { op:'powerDetails', sample:'A', slot:1 }, false))
      pool.close('A')
      const { turn, packets } = await investigate(t, ctx, mode)
      assert.equal(turn.actions, 2)
      assert.equal(turn.hypotheses.find(h => h.id === 'PAB').verdict, 'blocked')
      assert.equal(turn.hypotheses.find(h => h.id === 'DAB').verdict, 'challenged')
      assert.equal(current(file).pairs[0].kind, 'unknown')
      assert.match(current(file).pairs[0].conflicts.join(' '), /D3.*D0/)
      assert.match(current(file).pairs[0].reason, /A 为 D3，B 为 D0/)
      assert.ok(!a.waits && !b.waits)
      assert.equal(a.power.value.layers[0].completionModuleId, 'm0')
      const graph = buildGraph(file, 'A', 'detail')
      assert.ok(graph.edges.some(e => e.label === '回调地址落在' && e.to.endsWith('module-m0') && e.refs.includes(a.power.ref)),
        JSON.stringify([a.moduleCoverage, a.moduleRefs, a.power.ref, graph.edges.map(e=>[e.to,e.label]), current(file).findings[0].summary]))
      assert.match(project(file).samples[0].facts, /D3.*完成回调/)
      if (packets) {
        assert.equal(packets[0].samples[0].power.layers[0].target, undefined)
        const last = packets.at(-1)
        assert.equal(last.pairs[0].handoff.comparable, false)
        assert.equal(last.pairs[0].handoff.target, 'different')
        assert.deepEqual(last.samples.map(s => s.power.layers[0].target), ['D3','D0'])
        assert.equal(last.samples[0].power.state, 5)
        assert.equal(last.samples[0].power.waitReason, 7)
        assert.notEqual(last.samples[0].power.layers[0].module, last.samples[0].power.layers[0].callback)
      }
      await collector.resymbol(a, ['m0'], fresh(), '符号更新后重新核对')
      assert.equal(a.power.value.detailed, true)
      assert.equal(current(file).pairs[0].kind, 'unknown')
      assert.ok(file.evidence.find(e => e.id === a.power.ref && e.epoch === a.epoch && e.op === 'powerDetails'))
    })
  }
  test('0x9F/4 · 持锁线程与已等待、运行态区分，等待原因只在等待态参与', async t => {
    const running = powerFixture('pnp', legacy)
    running[0x17800 + 0x184] = 2
    const ctx = await scene(t, [powerFixture('pnp', legacy), running], true)
    const { file } = ctx
    const { turn, packets } = await investigate(t, ctx, 'D3')
    const [a, b] = packets.at(-1).samples
    assert.equal(a.power.role, 'pnp_lock_holder')
    assert.equal(a.power.state, 5)
    assert.equal(a.power.waitReason, 7)
    assert.equal(b.power.state, 2)
    assert.equal(b.power.waitReason, undefined)
    assert.equal(turn.hypotheses.find(h => h.id === 'LA').verdict, 'supported')
    assert.equal(turn.hypotheses.find(h => h.id === 'LB').verdict, 'challenged')
    assert.equal(turn.hypotheses.find(h => h.id === 'PAB').verdict, 'challenged')
    assert.equal(current(file).pairs[0].kind, 'unknown')
    assert.match(project(file).samples[0].facts, /等待原因码 7/)
    assert.ok(buildGraph(file,'A','detail').nodes.some(n => n.kind === 'thread' && n.detail.includes('等待原因码 7')))
  })
}
