// 显式运行的原生集成测试。只使用本进程刚刚绑定的随机端口，不读取已安装的模型或配置。
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { peerPrompt } from '../../src/shared/v2/lab'
import { sha } from '../eval-lab/schema'
import { runExperiment } from '../v2-eval-branch'
import type { SyntheticInput } from '../v2-harness'

interface Packet extends SyntheticInput {
  question?: string
  samples: Array<{ sample: string; ref: string; fault: { ref: string; targetClass?: string } }>
  pairs: Array<{ pair: string; access?: { leftTargetAtRightIP?: boolean; sameSiteAndOperation?: boolean } }>
  recent: unknown[]
  limits: SyntheticInput['limits'] & { requestsIncludingThis: number }
}
const marker = 'fixture_reply_marker'
const fakeModel = 'fixture-loopback-only'

// 故意覆盖空答、走错分支、过早打包、目录外编号、失败和超量。末三组按实际收到的字段给出合法计划。
function scripted(p: Packet, group: number) {
  const first = !p.recent.length
  const select: string[] = []
  const offer = (sample: string, op = 'faultDetails') => {
    const choice = p.choices.find(
      (c) => c.actions.length > 0 && c.actions.every((a) => a.sample === sample && a.op === op)
    )
    if (choice) select.push(choice.id)
  }
  if (group === 1 && first) offer('B')
  if (group === 2 && first) {
    const pair = p.choices.find(
      (c) =>
        c.actions.length === 2 &&
        c.actions.map((a) => a.sample).join('') === 'AC' &&
        c.actions.every((a) => a.op === 'faultDetails')
    )
    if (pair) select.push(pair.id)
    else {
      offer('A')
      offer('C')
    }
  }
  if (group === 3) select.push('K555')
  if (group === 6 && first) offer('A', 'threads')
  if (group === 7 && first) offer('B', 'lookup')
  if (group === 8 && first) offer('C', 'module')
  if (group >= 9) {
    if (first) offer('A')
    else {
      const kind = p.samples[0]!.fault.targetClass
      const peer = p.pairs.find(
        (x) =>
          x.pair[0] === 'A' &&
          (kind === 'kernel' ? x.access?.leftTargetAtRightIP : kind === 'zero' && x.access?.sameSiteAndOperation)
      )?.pair[1]
      if (peer) offer(peer)
    }
  }
  return {
    hypothesis: '选样练习',
    test: '核对新增现场',
    refs: p.samples.map((s) => s.fault.ref),
    select,
    interpretation: marker
  }
}

async function exercise(native: boolean) {
  let probes = 0,
    group = -1
  const received: string[] = []
  const failures: unknown[] = []
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.url, native ? '/api/chat' : '/v1/chat/completions')
      assert.equal(req.method, 'POST')
      assert.equal(req.headers.authorization, undefined)
      const parts: Buffer[] = []
      for await (const chunk of req) parts.push(chunk)
      const body = Buffer.concat(parts).toString('utf8')
      assert(
        !/ExampleIO|TRACE_PRIVATE|ntoskrnl|ntkrnlmp|\.dmp\b|\.sys\b|\.pdb\b|\.exe\b|22621|26100|peer-[123]-v1|relocated|same-site/i.test(
          body
        )
      )
      assert(!body.includes(marker))
      const p = JSON.parse(body)
      assert.equal(p.model, fakeModel)
      const fn = p.tools?.[0]?.function,
        format = p.format ?? p.response_format?.json_schema?.schema
      let answer: unknown = 'OK',
        tokens = 50
      if (p.messages[0].content.startsWith('Synthetic connection check')) {
        probes++
        if (fn) answer = { check: fn.parameters.properties.check.enum[0] }
        else if (format) answer = { check: format.properties.check.enum[0] }
      } else {
        received.push(sha(body))
        const input = p.messages[1].content
        assert(!/"(?:name|version|build|expected|scenario|path|branch|accessAddress)"\s*:/.test(input))
        const q: Packet = JSON.parse(input)
        assert.equal(q.question, native ? peerPrompt('A') : undefined)
        const first = q.limits.requestsIncludingThis === 3
        if (first) group++
        if (native) {
          assert(!p.truncate && !p.shift && !p.think && !p.stream)
          assert.equal(p.options.num_predict, 1000)
          if (!first) assert(format?.properties?.refs)
        }
        if (first || !native) assert.equal(fn?.name, 'submit_plan')
        if (group === 4) {
          res.writeHead(503)
          res.end(marker)
          return
        }
        if (group === 5) tokens = 1250
        answer = scripted(q, group)
      }
      const message = {
        role: 'assistant',
        content: fn ? '' : JSON.stringify(answer),
        tool_calls: fn
          ? [{ type: 'function', function: { name: fn.name, arguments: native ? answer : JSON.stringify(answer) } }]
          : undefined
      }
      const data = native
        ? { message, done: true, done_reason: 'stop', prompt_eval_count: 500, eval_count: tokens }
        : {
            choices: [{ message, finish_reason: fn ? 'tool_calls' : 'stop' }],
            usage: { prompt_tokens: 500, completion_tokens: tokens, total_tokens: 500 + tokens }
          }
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(data))
    } catch (error) {
      failures.push(error)
      res.writeHead(500)
      res.end()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    assert(address && typeof address === 'object' && address.address === '127.0.0.1')
    const endpoint = 'http://127.0.0.1:' + address.port + (native ? '' : '/v1')
    const args = ['--local-model', endpoint, '--model', fakeModel, '--allow-synthetic']
    if (native) args.push('--ollama-native', '--synthetic-question')
    await assert.rejects(runExperiment([...args, '--pin', '0'.repeat(64)]), /指纹不符/)
    assert(!probes && !received.length)
    const result = await runExperiment(args)
    if (failures.length) throw failures[0]
    const planned = result.rows.filter((r) => r.mode !== 'local')
    assert.equal(result.allPassed, false)
    assert.equal(planned.length, 12)
    assert.equal(group, 11)
    assert.equal(result.rows.length, 18)
    assert.equal(probes, 3)
    assert.equal(result.probe?.probes.length, probes)
    assert.equal(
      planned.reduce((n, r) => n + r.calls, 0),
      received.length
    )
    assert.deepEqual(
      planned.flatMap((r) => r.requests.map((q) => q.bodyDigest)),
      received
    )
    assert(result.summary.initialBlind)
    assert.equal(result.summary.question, native)
    assert(planned.every((r) => r.requests.every((q) => q.addressed)))
    const exported = JSON.stringify(result)
    assert(
      ![marker, fakeModel, peerPrompt('A'), '127.0.0.1', 'TRACE_PRIVATE', 'ExampleIO', '.dmp', '.sys'].some((x) =>
        exported.includes(x)
      )
    )
    assert.equal(planned[0]!.stopKind, 'no-selection')
    assert(!planned[0]!.complete && planned[0]!.cache.complete && planned[0]!.cache.actions === 2)
    assert.equal(planned[1]!.stopKind, 'different-start')
    assert.equal(planned[2]!.stopKind, 'bundled-start')
    assert(planned[2]!.exact && !planned[2]!.decision!.eligible && !planned[2]!.pass)
    assert.equal(planned[3]!.stopKind, 'invalid-plan-or-accounting')
    assert.equal(planned[4]!.stopKind, 'transport')
    assert.equal(planned[4]!.requests[0]!.httpStatus, 503)
    assert.equal(planned[5]!.stopKind, 'budget-overrun')
    assert.equal(planned[6]!.path[0], 'A.threads')
    assert.deepEqual(planned[7]!.path, ['B.lookup', 'B.lookup'])
    assert.equal(planned[8]!.path[0], 'C.module')
    assert(planned.slice(9).every((r) => r.pass && r.tokenBudget === 'verified'))
    assert.equal(result.summary.comparison.eligible.total, 6)
    assert.equal(result.summary.comparison.eligible.hits, 4)
  } finally {
    server.close()
    await once(server, 'close')
  }
}

test('分支试验，匿名 Chat 回环替身，包括真实预算、失败路径及正文核账', () => exercise(false))
test('分支试验，原生回环替身，固定合成问题、工具调用和后续结构化复核', () => exercise(true))
