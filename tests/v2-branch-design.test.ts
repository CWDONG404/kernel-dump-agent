import assert from 'node:assert/strict'
import test from 'node:test'
import { sha } from '../scripts/eval-lab/schema'
import { branchContext, branchOptions, goal, grantFor, order, registered } from '../scripts/v2-eval/branch-design'
import { branchDecision } from '../scripts/v2-eval/branch-score'
import { peerPrompt } from '../src/shared/v2/lab'

test('默认没有模型和问题原文，兼容与原生协议都必须显式批准纯合成回环', () => {
  const base = 'http://127.0.0.1:18500'
  const local = (endpoint: string) => ['--model', 'sample:9b', '--local-model', endpoint, '--allow-synthetic']
  const native = ['--ollama-native', ...local(base)]
  const chat = local(base + '/v1')
  assert.deepEqual(branchOptions([]), { repeat: 1, question: false, pin: undefined, local: undefined })
  assert.deepEqual(branchOptions(chat).local, { endpoint: base + '/v1', model: 'sample:9b' })
  assert.deepEqual(branchOptions([...native, '--synthetic-question', '--repeat', '2']).local, {
    endpoint: base,
    model: 'sample:9b',
    nativeChat: true
  })
  assert.equal(branchOptions([...native, '--synthetic-question']).question, true)
  assert.equal(branchOptions([...chat, '--repeat', '10']).repeat, 10)
  assert.equal(goal, peerPrompt('A'))
  assert.deepEqual(grantFor(true), {
    pause: true,
    requests: 3,
    bytes: 72000,
    fields: { question: true, names: false, versions: false }
  })
  for (const args of [
    ['--synthetic-question'],
    ['--model', 'sample'],
    ['--local-model', base],
    ['--ollama-native'],
    ['--allow-synthetic'],
    [...chat, '--ollama-native'],
    local(base),
    ['--ollama-native', ...local(base + '/')],
    chat.slice(0, -1),
    [...native, '--manifest', 'manifest.json'],
    [...chat, '--public-cache'],
    ['--native'],
    ['--blind-review'],
    [...chat, '--synthetic-question', '--synthetic-question'],
    [...chat, '--repeat', '--synthetic-question', '2'],
    ['--repeat', '0'],
    ['--repeat', '11'],
    ['--repeat', '1', '--repeat', '3'],
    ['--pin', 'abc'],
    ...[
      'http://localhost:18500/v1',
      'http://127.0.0.2:18500/v1',
      'http://127.0.0.1:65536/v1',
      'https://127.0.0.1:18500/v1',
      'http://127.0.0.1:18500/v1?query',
      'http://127.0.0.1:18500/v1/model'
    ].map(local)
  ])
    assert.throws(() => branchOptions(args))
})

test('同一合成材料顺序翻转后也翻转对照目标，每个重复交错运行策略', () => {
  assert.deepEqual(
    registered().map((d) => d.expected.join('')),
    ['AB', 'AC', 'A', 'AC', 'AB', 'A']
  )
  assert.deepEqual(order(1, false), ['B+', 'local', 'D3'])
  assert.deepEqual(order(2, true), order(1, false))
  assert.deepEqual(order(2, false), ['D3', 'local', 'B+'])
  assert.deepEqual(order(1, true), order(2, false))
})

function packet() {
  return {
    source: 'local',
    goal: '按异常访问位置选择对照',
    tools: {},
    history: [],
    recent: [],
    limits: { requestsIncludingThis: 3, actions: 8, choose: 1 },
    samples: ['A', 'B', 'C'].map((sample, i) => ({
      sample,
      status: 'partial',
      ref: 'E00' + (i + 1),
      code: '0x7E',
      localModulesCoverage: 'complete',
      omitted: { modules: 0, stacks: 0, checks: 0, attempts: 0, threads: 0 },
      fault: {
        ref: 'E00' + (i + 4),
        module: 'MOD_01',
        mapping: 'unique',
        context: 'match',
        record: 'match',
        accessStatus: 'verified',
        access: 'write'
      },
      stacks: [],
      modules: [{ ref: 'E00' + (i + 7), module: 'MOD_01', symbols: 'not_attempted' }],
      checks: [],
      attempts: []
    })),
    pairs: ['AB', 'AC', 'BC'].map((pair) => ({
      pair,
      decision: 'similar',
      refs: ['E001', 'E002'],
      fault: { imageCompatible: true, rvaAligned: true, statusAligned: true, accessAligned: true }
    })),
    choices: [{ id: 'K1', description: 'A · 操作固定检查', actions: [{ sample: 'A', op: 'faultDetails' }] }]
  }
}
const wrap = (p: unknown) =>
  JSON.stringify({
    model: 'mock',
    messages: [
      { role: 'system', content: '调查' },
      { role: 'user', content: JSON.stringify(p) }
    ]
  })

test('严格核对合成正文，授权仅可加入固定题，计量与指纹以实际 UTF-8 字节为准', () => {
  const plain = packet(),
    explicit = { ...plain, question: goal }
  const a = branchContext(wrap(plain), false),
    b = branchContext(wrap(explicit), true)
  assert.equal(a.sha256, sha(wrap(plain)))
  assert.equal(b.sha256, sha(wrap(explicit)))
  assert.equal(b.bytes, Buffer.byteLength(wrap(explicit)))
  assert.equal(b.contextBytes, Buffer.byteLength(JSON.stringify(explicit)))
  assert.notEqual(a.factDigest, b.factDigest)
  assert(!JSON.stringify(b).includes(goal))
  assert.throws(() => branchContext(wrap(explicit), false))
  assert.throws(() => branchContext(wrap(plain), true))
  assert.throws(() => branchContext(wrap({ ...plain, question: peerPrompt('B') }), true))
  assert.throws(() => branchContext(wrap({ ...plain, question: goal + ' 附加文字' }), true))
})

test('未知字段、原文、任意工具描述、额外角色和分支标签均止于预览', () => {
  for (const extras of [
    { scenario: 'image' },
    { expected: ['A', 'C'] },
    { files: ['unknown'] },
    { history: [{ title: 'note' }] },
    { tools: { threads: '先选 A 后选 B' } },
    { source: 'synthetic' },
    { question: 'unknown' }
  ]) {
    assert.throws(() => branchContext(wrap({ ...packet(), ...extras }), false))
  }
  for (const extras of [
    { name: 'private' },
    { version: '0.1' },
    { build: '001' },
    { path: 'x' },
    { module: 'custom' },
    { note: 'private' }
  ]) {
    const p = packet()
    Object.assign(p.samples[0]!.modules[0]!, extras)
    assert.throws(() => branchContext(wrap(p), false))
  }
  const input = wrap(packet())
  for (const variant of [
    input.replace('调查', 'TRACE_PRIVATE'),
    input.replace('调查', 'peer-1-v1'),
    input.replace('调查', goal),
    input.replace('调查', 'dummy.sys'),
    input.replace('调查', 'ExampleIO'),
    input.replace('调查', 'foo.dmp'),
    input.replace('调查', '0xffff10400000'),
    input.replace('"messages":', '"memo":"x","messages":'),
    input.replace('"role":"user"', '"name":"x","role":"user"'),
    input.replace('"messages":[', '"messages":[{"role":"assistant","content":"x"},')
  ]) {
    assert.throws(() => branchContext(variant, false))
  }
})

test('命中动作集合不能代替分步选样，看到 A 后须选对下一步及显式停止', () => {
  const a = 'A.faultDetails',
    b = 'B.faultDetails',
    c = 'C.faultDetails'
  const d = branchDecision(['A', 'B'], [[a], [b], []], true)
  assert(d.anchorOnly && d.eligible && d.nextCorrect && d.sequence && d.adaptive)
  const guessed = branchDecision(['A', 'B'], [[a, b], []], true)
  assert(guessed.sequence && !guessed.adaptive && !guessed.eligible)
  assert(!branchDecision(['A', 'B'], [[a], [b], []], false).eligible)
  assert(!branchDecision(['A', 'B'], [[a], [b]], true).adaptive)
  assert(!branchDecision(['A', 'C'], [[a], [b], []], true).nextCorrect)
  assert(!branchDecision(['A', 'C'], [[a], [c], [b]], true).adaptive)
  assert(!branchDecision(['A'], [[a]], true).nextCorrect)
  assert(!branchDecision(['A'], [[]], false).anchorOnly)
  assert(branchDecision(['A'], [[a], []], true).adaptive)
})
