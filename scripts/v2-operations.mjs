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

import { fixtureDump } from '../src/main/v2/lab-fixture.mjs'
import { inPageFixture } from './v2-inpage-fixture.mjs'

const unregister = register()
const { Investigator } = await import('../src/main/v2/agent.ts')
const { EnginePool } = await import('../src/main/v2/bridge.ts')
const { Collector, actionKey, allowed } = await import('../src/main/v2/collector.ts')
const { inspect } = await import('../src/main/v2/files.ts')
const { newCase, addSample, Journal } = await import('../src/main/v2/journal.ts')
const { revise } = await import('../src/main/v2/judgment.ts')
const { checkModelFacts } = await import('../src/main/v2/model-facts.ts')
const { ModelGateway } = await import('../src/main/v2/models/index.ts')
const { preparePlan } = await import('../src/main/v2/planning.ts')
const { buildReport, bugSummary } = await import('../src/main/v2/reports/index.ts')
const { project } = await import('../src/main/v2/reports/projection.ts')
const { current } = await import('../src/shared/v2/case.ts')
const { pageFailure } = await import('../src/shared/v2/inpage.ts')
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

// 强制复读基础动作时，实际请求仍带 detail。用两次不同的原生进程排除旧会话或缓存碰巧命中。
// 仅在内存生成匿名投影和核验用的反例，不启动模型或发送请求。
async function forceReadback({ file, collector, journal, pool }, turn, op) {
  const sample = file.samples[0]
  const actions = [op, op + 'Details'].map(name => ({ sample: 'A', op: name }))
  const prior = file.evidence.find(e => e.id === sample[op].ref)
  assert.equal(prior.op, actions[1].op)
  const previous = journal.raw(prior.id)
  assert.equal(JSON.parse(previous).response.data.detailed, true)
  pool.close('A')
  const step = await collector.run(actions[0], '重开后强制复读并保留细项', fresh(), true)
  assert.equal(step.source, 'new', step.outcome)
  const ref = sample[op].ref
  assert.notEqual(ref, prior.id, step.outcome)
  assert.deepEqual(step.refs, [ref])
  const row = file.evidence.find(e => e.id === ref)
  assert.equal(row.source, 'dbgeng')
  assert.equal(row.op, op)
  assert.equal(row.replaces, prior.id)
  assert.equal(row.epoch, sample.epoch)
  assert.ok(row.instance && row.instance !== prior.instance)
  assert.ok(file.evidence.some(e => e.target === 'A' && e.op === 'reopen' && e.instance === row.instance))
  assert.ok(['complete', 'partial'].includes(row.coverage), row.detail)
  assert.equal(journal.raw(prior.id), previous)
  const { command, response } = JSON.parse(journal.raw(ref))
  assert.deepEqual(command, { op, detail: 'operation' })
  assert.equal(row.queryDetail, command.detail)
  assert.equal(response.ok, true)
  assert.equal(response.data.detailed, true)
  const count = file.evidence.length
  for (const action of actions) {
    assert.equal(sample.actions[actionKey(action)], ref)
    const hit = await collector.run(action, '复用本次复读', fresh())
    assert.equal(hit.source, 'existing')
    assert.deepEqual(hit.refs, [ref])
  }
  assert.equal(file.evidence.length, count)
  revise(file, '复核强制复读后的现场')
  verifyReadback(file, turn, row, response)

  // 再开一个新的进程，只查模块。上个实例的线程编号和包含该编号的动作缓存必须失效。
  if (op === 'power') assert.ok(sample.power.value.threadId)
  pool.close('A')
  const lookup = await collector.run({ sample: 'A', op: 'module', moduleId: 'm0' }, '另一次重开仅查询模块', fresh(), true)
  assert.equal(lookup.source, 'new', lookup.outcome)
  const module = file.evidence.find(e => e.id === lookup.refs[0])
  assert.equal(module.op, 'module')
  assert.equal(sample.moduleRefs.m0, module.id, module.detail)
  assert.ok(module.instance && module.instance !== row.instance)
  assert.ok(file.evidence.some(e => e.target === 'A' && e.op === 'reopen' && e.instance === module.instance))
  assert.equal(sample[op].ref, ref)
  if (op === 'power') {
    assert.equal(sample.power.value.threadId, undefined)
    for (const action of actions) assert.equal(sample.actions[actionKey(action)], undefined)
  }
  assert.deepEqual(JSON.parse(journal.raw(ref)), { command, response })
  revise(file, '核对另一进程查询后保留的实测细项')
  verifyReadback(file, turn, row, response)
}

function verifyReadback(file, turn, row, response) {
  const { id: ref, op } = row
  const snapshot = structuredClone(file)
  const [a] = snapshot.samples
  const graph = buildGraph(snapshot, 'A', 'detail')
  const fault = op === 'fault'
  const edge = graph.edges.find(e => e.label === (fault ? '访问目标落在' : '回调地址落在') && e.to.endsWith('module-m0'))
  assert.ok(edge?.refs.includes(ref) && edge.refs.includes(a.moduleRefs.m0) && !edge.refs.includes(row.replaces))
  const plan = preparePlan(snapshot, turn, grant.fields, true, 8)
  assert.doesNotMatch(plan.request.user, privateText)
  const packet = JSON.parse(plan.request.user)
  const view = packet.samples.find(s => s.sample === 'A')
  assert.equal(view[op].ref, ref)
  assert.ok(plan.refs.has(ref))
  const alias = fault ? view.fault.targetModule : view.power.layers[0].callback
  assert.match(alias, /^MOD_\d+$/)
  assert.ok(view.modules.some(m => m.module === alias && m.ref === a.moduleRefs.m0))
  if (fault) {
    assert.equal(response.data.targetModuleId, 'm0')
    assert.equal(view.fault.targetClass, 'kernel')
    assert.equal(view.fault.targetByte, 'unavailable')
    assert.equal(packet.pairs[0].fault.targetClassAligned, false)
  } else {
    assert.equal(response.data.layers[0].completionModuleId, 'm0')
    assert.equal(view.power.layers[0].target, 'D3')
    assert.equal(packet.pairs[0].handoff.target, 'different')
  }
  const modelNote = fault ? 'A 访问了零地址。' : 'A 请求目标为 D0。'
  const checks = checkModelFacts(snapshot, { ...turn, modelRefs: [ref], modelNote }, plan.refs)
  assert.ok(checks.some(c => c.sample === 'A' && c.ref === ref && c.cited && c.mismatch))
  assert.equal(file.sends.length, 0)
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
    if (mode === 'local') await forceReadback(ctx, turn, 'fault')
  })
}

for (const mode of ['local', 'B+', 'D3']) {
  test('0x7E 调入失败 · 同指令同目标，下层返回不同，取证之后修订解释 · ' + mode, async t => {
    const ctx = await scene(t, [inPageFixture('timeout'), inPageFixture('device')])
    const { file, pool } = ctx
    const first = current(file)
    assert.equal(first.pairs[0].kind, 'similar')
    assert.equal(file.samples[0].fault.value.ip, file.samples[1].fault.value.ip)
    assert.equal(file.samples[0].fault.value.accessAddress, file.samples[1].fault.value.accessAddress)
    for (const s of file.samples) {
      assert.equal(s.fault.value.inPageStatus, 'available')
      assert.equal(s.fault.value.ioStatus, undefined)
      assert.throws(() => allowed(s, { op:'faultDetails', sample:s.id, ioStatus:'0xc00000b5' }, false))
    }
    assert.match(first.pairs[0].reason, /下层 I\/O 状态尚未核齐/)
    assert.doesNotMatch(JSON.stringify(first), /c00000b5|c0000185|坏对象|内存破坏|异常对象来源/i)
    pool.close('A')
    const { turn, packets } = await investigate(t, ctx, mode)
    assert.equal(turn.actions, 2)
    const latest = current(file)
    assert.match(latest.pairs[0].reason, /I\/O 超时.*设备 I\/O 错误/)
    assert.match(latest.pairs[0].conflicts.join(' '), /下层 I\/O 状态不同/)
    assert.equal(latest.pairs[0].kind, 'similar')
    assert.ok(latest.changes.some(s=>s.includes('下层 I/O 状态不同')))
    assert.equal(turn.hypotheses.find(h=>h.id==='IAB')?.verdict,'challenged')
    assert(!turn.hypotheses.some(h=>/^V/.test(h.id)))
    const projection = JSON.stringify(project(file))
    assert.match(projection,/STATUS_IO_TIMEOUT/)
    assert.match(projection,/STATUS_IO_DEVICE_ERROR/)
    for (const s of file.samples) {
      const info = s.fault.value
      assert.equal(info.inPageStatus, 'verified')
      assert.equal(info.ioStatus, s.id==='A'?'0xc00000b5':'0xc0000185')
      assert.ok(turn.hypotheses.find(h=>h.id==='IAB').against.includes(s.fault.ref))
      assert.ok(buildGraph(file,s.id,'detail').nodes.some(n=>n.refs.includes(s.fault.ref) && n.subtitle.includes(info.ioStatus)))
    }
    if (packets) {
      assert.equal(packets[0].samples[0].fault.inPage, 'available')
      assert.equal(packets[0].samples[0].fault.ioCategory, undefined)
      assert.deepEqual(packets.at(-1).samples.map(s=>s.fault.ioCategory), ['timeout','device_error'])
      assert.doesNotMatch(JSON.stringify(packets),/c00000b5|c0000185|STATUS_IO_|ioStatus/i)
    }
    const count = file.evidence.length
    const again = await new Investigator(ctx.collector).ask({
      goal:'下层 I/O 状态是否一致？', scope:'all', method:'local', strategy:'D3'
    },fresh())
    assert.equal(again.actions,0)
    assert.match(again.answer,/I\/O 超时/)
    assert.match(again.answer,/设备 I\/O 错误/)
    assert(file.samples.every(s=>again.refs.includes(s.fault.ref)))
    assert.equal(file.evidence.length,count)
  })
}
for (const [variant, expected] of [['alias','supported'], ['noncanonical','blocked'], ['truncated','blocked'],
  ['missing-context','supported'], ['short','blocked'], ['conflict','blocked']]) {
  test('0x7E 调入失败 · 定向追问与覆盖约束 · '+variant,async t=>{
    const {file,collector} = await scene(t,[inPageFixture('timeout'),inPageFixture(variant)])
    const turn = await new Investigator(collector).ask({goal:'核对页面调入的下层状态',scope:'all',method:'local',strategy:'D3'},fresh())
    assert.equal(turn.actions,['short','conflict'].includes(variant)?1:2,turn.stop)
    assert.ok(turn.steps.every(s=>s.action?.op==='faultDetails'))
    const h=turn.hypotheses.find(h=>h.id==='IAB')
    assert.equal(h?.verdict,expected)
    assert.equal(current(file).pairs[0].kind==='joint',false)
    assert.equal(file.samples[1].fault.value.ioStatus,expected==='supported'?'0xc00000b5':undefined)
    assert.match(turn.answer,/I\/O 超时/)
    if(expected==='blocked')assert.match(turn.answer,/未核|未能|冲突|不足|缺失|不完整|无法/)
    if(variant==='truncated'){
      const failure=file.evidence.find(e=>e.target==='B'&&e.op==='faultDetails'&&e.coverage==='failed')
      assert(failure)
      assert(turn.refs.includes(failure.id))
      const repeated=await new Investigator(collector).ask({goal:'核对下层 I/O 状态',scope:'all',method:'local',strategy:'D3'},fresh())
      assert.equal(repeated.actions,0)
      assert.ok(repeated.refs.includes(failure.id))
    }
  })
}

test('历史调入记录需保持原始状态、类别和现场一致，脱敏包隐藏未收录的状态', async t=>{
  const {file,collector}=await scene(t,[inPageFixture('other'),inPageFixture('resources')])
  const turn=await new Investigator(collector).ask({goal:'下层 I/O 错误',scope:'all',method:'local',strategy:'D3'},fresh())
  assert.equal(turn.actions,2)
  const [s]=file.samples
  assert.equal(pageFailure(s).code,'0xc0000001')
  const exported=JSON.stringify(project(file))
  assert.match(exported,/其他错误（原始状态仅留本机）/)
  assert.match(exported,/STATUS_INSUFFICIENT_RESOURCES/)
  assert.doesNotMatch(exported,/c0000001/i)
  for(const edit of [
    { ioCategory:'timeout' }, {ioStatus:undefined}, {exceptionCode:'0xc0000005'}, {detailed:false},
    {inPageStatus:'available'}, {contextIP:'mismatch'}, {savedIP:'0x0'}, {exceptionAddress:'0x10'},
    {accessStatus:'verified'}, {exceptionRecord:'missing'}
  ]) assert.equal(pageFailure(s,{...s.fault.value,...edit}),undefined)
  const other = structuredClone(s)
  other.open.value.args[0]='0x12345678c0000006'
  assert.equal(pageFailure(other),undefined)
})

function diagnosticFixture(code, status) {
  const data = fixtureDump({ code })
  if (status) {
    data.writeBigUInt64LE(status, 0x40)
    data.fill(0, 0x50, 0x60)
  } else data.fill(0, 0x40, 0x60)
  return data
}

test('Live 专用码不可断言系统停止或从采样 CPU 栈提名驱动，保留原始现场和核对入口', async t => {
  const { file, collector } = await scene(t, [0x141, 0x117, 0x161].map(c => diagnosticFixture(c)))
  const j = current(file)
  for (const s of file.samples) {
    assert(s.stacks.some(st=>st.value.frames.some(f=>f.moduleId==='m1')))
    const finding = j.findings.find(row=>row.target===s.id)
    assert.match(finding.headline, /实时转储/)
    assert.equal(finding.candidates.length, 0)
    assert.doesNotMatch(finding.summary, /无法继续运行/)
    const root = buildGraph(file,s.id,'detail').nodes.find(n=>n.kind==='bugcheck')
    assert.match(root.subtitle, /实时转储/)
    assert(root.refs.includes(s.open.ref))
  }
  for (const p of j.pairs) {
    assert.equal(p.kind,'unknown')
    assert.match(p.reason,/实时转储/)
  }
  const view=project(file)
  assert.match(view.headline,/实时转储/)
  assert.match(buildReport(file),/<h1>内核实时转储调查报告<\/h1>/)
  assert.doesNotMatch(bugSummary(file), /内核崩溃调查|无法继续运行/)
  assert.equal(view.samples[0].name,'VIDEO_ENGINE_TIMEOUT_DETECTED')
  assert(view.samples.every(s=>s.facts.includes('实时转储') && !s.candidates.length))
  const answer=await new Investigator(collector).ask({goal:'为什么蓝屏？',scope:'A',method:'local',strategy:'D3'},fresh())
  assert.match(answer.answer,/实时转储/)
  assert.equal(answer.actions,0)
})

test('存在双用途的诊断码不排除真实蓝屏，也不单凭采集栈归责',async t=>{
  const {file} = await scene(t,[0x124,0x144,0x164].map(c=>diagnosticFixture(c)))
  for(const finding of current(file).findings) {
    assert.match(finding.summary,/实时转储/)
    assert.doesNotMatch(finding.headline,/无法继续运行/)
    assert.equal(finding.candidates.length,0)
  }
  assert.match(current(file).findings[0].summary,/WHEA/)
})

test('0x1E 的第一个参数是异常码，相同位置但不同异常不可忽略，零扩展与符号扩展可对齐', async t => {
  const {file}=await scene(t,[0xffffffffc0000005n,0xffffffffc0000096n,0xc0000005n].map(v=>diagnosticFixture(0x1e,v)))
  const [a,b,c]=file.samples
  const j=current(file)
  assert.equal(a.fault.value.ip,b.fault.value.ip)
  assert.equal(b.fault.value.ip,c.fault.value.ip)
  const diff=j.pairs.find(p=>p.left==='A'&&p.right==='B')
  assert.equal(diff.kind,'unknown')
  assert(diff.conflicts.includes('异常状态码不同'))
  assert(diff.common.some(text=>text.includes('RVA')))
  assert([a,b].every(s=>diff.refs.includes(s.open.ref)))
  const same=j.pairs.find(p=>p.left==='A'&&p.right==='C')
  assert.equal(same.kind,'similar')
  assert(!same.conflicts.includes('异常状态码不同'))
  assert.match(JSON.stringify(project(file)),/异常状态码不同/)
})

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
      if (mode === 'local') await forceReadback(ctx, turn, 'power')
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
