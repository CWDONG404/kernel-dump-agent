// 此验收题只测在分支条件改变时能否选择不同的第二份样本。绝不把结果当成故障命中率。
import assert from 'node:assert/strict'
import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Investigator, limits, type AgentHooks } from '../src/main/v2/agent'
import { EnginePool } from '../src/main/v2/bridge'
import { Collector } from '../src/main/v2/collector'
import { hashFile, inspect } from '../src/main/v2/files'
import { addSample, Journal, newCase } from '../src/main/v2/journal'
import { peerFixture } from '../src/main/v2/lab-fixture.mjs'
import { checkDirectories } from '../src/main/v2/symbol-source/identity'
import { type Plan } from '../src/main/v2/planning'
import { type Strategy } from '../src/shared/v2/case'
import { allowance, fresh, simulatedGateway, type SyntheticInput } from './v2-harness'
import { measure, type Context } from './v2-eval/service'
import { project, versions } from './v2-eval/material'
import { sha } from './eval-lab/schema'

type Packet = Omit<SyntheticInput, 'samples'> & {
  samples: { sample: string; ref: string; fault: { ref: string; targetClass?: string; targetMapping?: string } }[]
  pairs: {
    pair: string
    access?: { sameSiteAndOperation: boolean; leftTargetAtRightIP?: boolean; refs: string[] }
  }[]
}

// 隔离于判分器。规则替身只能拿到真实网关准备的最少字段；约定从第一份开始，
// 不知道 A 的访问目标、B/C 顺序、文件特征、期望答案或 B+/D3 策略名称。
function policy(input: SyntheticInput): Plan {
  const packet = input as Packet
  const first = packet.samples[0]!
  const kind = first.fault.targetClass
  const options = packet.pairs.filter(
    (p) =>
      p.pair.startsWith(first.sample) &&
      p.access &&
      (kind === 'zero' ? p.access.sameSiteAndOperation : kind === 'kernel' && p.access.leftTargetAtRightIP)
  )
  const candidate = !kind ? first.sample : options.length === 1 ? options[0]!.pair[1] : undefined
  const choice =
    candidate &&
    packet.choices.find(
      (k) => k.actions.length === 1 && k.actions[0]!.sample === candidate && k.actions[0]!.op === 'faultDetails'
    )
  return {
    hypothesis: '第一份样本的访问目标可能提供可在别处验证的位置。',
    test: '选出唯一对照，补查对照自己的目标；不能选出则停止。',
    select: choice ? [choice.id] : [],
    refs: [...new Set([first.fault.ref, ...packet.pairs.flatMap((p) => p.access?.refs ?? [])])],
    interpretation: '这是验证动态选样能力的规则替身，结果不代表故障归因。'
  }
}
type Fixture = 'image' | 'null' | 'captured'
type Mode = 'local' | Strategy
const tmp = join(project, '.tmp')
const goal = '以样本 A 为起点，按访问目标找对照'
async function trial(input: Fixture, swapped: boolean, mode: Mode) {
  const workspace = await mkdtemp(join(tmp, 'peer-x64-'))
  const pool = new EnginePool({ exe: join(project, 'resources/native/dump-engine.exe'), scratch: workspace })
  const file = newCase('TRACE_PRIVATE')
  const journal = new Journal(file)
  const collector = new Collector(journal, { pool })
  const model = mode === 'local' ? undefined : await simulatedGateway(policy)
  const previews: Context[] = [],
    plans: Parameters<NonNullable<AgentHooks['observe']>>[0][] = []
  const agent = new Investigator(collector, {
    model: model?.model,
    consent: async (p) => {
      if (!model || p.kind !== 'model') return false
      previews.push(measure(p.payload, false))
      return true
    },
    observe: (r) => plans.push(r)
  })
  const fixtures = [peerFixture(input), peerFixture('relocated'), peerFixture('same-site')]
  if (swapped) fixtures.splice(1, 2, fixtures[2]!, fixtures[1]!)
  const digests = fixtures.map(sha)
  try {
    for (const [i, data] of fixtures.entries()) {
      const path = join(workspace, 'TRACE_PRIVATE_' + i + '.dmp')
      await writeFile(path, data, { flag: 'wx' })
      addSample(file, await inspect(path))
    }
    await collector.initial(file.samples, fresh())
    assert.deepEqual(
      file.samples.map((s) => s.file.sha256),
      digests
    )
    for (const s of file.samples) {
      assert(
        s.open &&
          s.moduleCoverage === 'complete' &&
          s.fault?.value.contextIP === 'match' &&
          s.fault.value.accessStatus === 'verified',
        s.error ?? '缺少初查'
      )
      assert(!s.fault.value.detailed && !s.fault.value.targetClass)
    }
    // 本机已知异常参数。首轮模型投影不含原始地址，待本机实读范围和可读性后才有目标分类。
    const start = file.evidence.length
    const turn = await agent.ask(
      {
        scope: 'all',
        goal,
        method: mode === 'local' ? 'local' : 'model',
        strategy: mode === 'local' ? 'D3' : mode,
        grant: model ? { ...allowance, pause: true } : undefined
      },
      fresh()
    )
    const expected = input === 'captured' ? ['A'] : ['A', (input === 'image') !== swapped ? 'B' : 'C']
    const steps = turn.steps.filter((s) => s.action)
    const trace = steps.map((s) => s.sample)
    assert.deepEqual(trace, expected, mode + ' · ' + input + ' · ' + turn.stop + ' · ' + turn.answer)
    assert(!turn.steps.some((s) => s.source === 'denied'))
    assert(
      turn.actions === expected.length &&
        turn.actions <= limits.actions &&
        turn.elapsedMs <= limits.elapsedMs &&
        (turn.bytes ?? 0) <= limits.bytes
    )
    const actual = file.evidence.slice(start).filter((e) => e.source === 'dbgeng' && e.op === 'faultDetails')
    assert.deepEqual(
      actual.map((e) => e.target),
      expected
    )
    const receipts = actual.map((e, i) => {
      const s = file.samples.find((s) => s.id === e.target)!
      assert.equal(e.epoch, s.epoch)
      assert(e.coverage === 'partial' || e.coverage === 'complete')
      assert(s.fault?.ref === e.id && s.fault.value.detailed && e.digest === sha(journal.raw(e.id)))
      assert(
        turn.refs.includes(e.id) &&
          steps[i]!.refs.includes(e.id) &&
          steps[i]!.source === 'new' &&
          steps[i]!.action!.op === 'faultDetails'
      )
      return {
        sample: e.target,
        id: e.id,
        digest: e.digest,
        coverage: e.coverage,
        kind: s.fault.value.targetClass,
        mapping: s.fault.value.targetMapping,
        byte: s.fault.value.targetPage
      }
    })
    const h = turn.hypotheses.find((h) => h.id.startsWith('X'))
    if (expected.length === 1) {
      assert(!h)
      assert.match(turn.answer, /停止定向补查/)
    } else {
      assert.equal(h?.verdict, 'supported')
      for (const e of actual) assert(h!.support.includes(e.id))
      if (input === 'image') {
        const a = file.samples[0]!.fault!.value,
          b = file.samples.find((s) => s.id === expected[1])!.fault!.value
        assert.notEqual(a.accessAddress, b.ip, '应覆盖基址不同的映像')
      }
    }
    assert.equal(turn.calls, model ? expected.length + 1 : 0)
    assert.equal(turn.calls, previews.length)
    assert.equal(turn.calls, plans.length)
    assert.equal(turn.calls, file.sends.length)
    assert.equal(turn.calls, model?.bodies.length ?? 0)
    assert.equal(
      turn.bytes,
      previews.reduce((n, c) => n + c.bytes, 0)
    )
    for (const [i, preview] of previews.entries()) {
      const record = file.sends[i]!,
        plan = plans[i]!
      assert(record.status === 'completed' && record.receipt?.outcome === 'success' && record.receipt.dispatched)
      for (const digest of [
        record.request.bodySha256,
        record.receipt.bodySha256,
        sha(model!.bodies[i]!),
        sha(journal.raw(record.ref))
      ])
        assert.equal(digest, preview.sha256)
      assert.equal(preview.limits.requestsIncludingThis, limits.calls - i)
      assert.equal(preview.limits.actions, limits.actions - i)
      assert.equal(preview.limits.choose, mode === 'B+' ? 1 : limits.actions - i)
      assert(plan.refs.length && plan.refs.every((r) => preview.refs.includes(r)))
      for (const [j, e] of actual.entries())
        assert.equal(preview.refs.includes(e.id), j < i, '不得引用未采集的未来证据')
      assert.deepEqual(
        plan.choices.flatMap((k) => plan.menu[Number(k.slice(1)) - 1] ?? []),
        expected[i] ? [expected[i] + '.faultDetails'] : []
      )
    }
    if (model) {
      for (const e of actual) assert(turn.modelRefs?.includes(e.id))
      assert.match(turn.stop, /^模型停止补查/)
    }
    for (const [i, s] of file.samples.entries()) assert.equal(await hashFile(s.file, fresh()), digests[i])
    const repeat = await agent.ask({ scope: 'all', goal, method: 'local', strategy: 'D3' }, fresh())
    assert.equal(repeat.actions, 0, '已取得的资料不能重复收费')
    return {
      mode,
      input,
      swapped,
      files: digests,
      trace,
      receipts,
      first: previews[0]?.sha256,
      facts: previews.map((p) => p.factDigest),
      calls: turn.calls,
      bytes: turn.bytes,
      elapsedMs: turn.elapsedMs,
      verdict: h?.verdict ?? 'no-selection'
    }
  } finally {
    pool.close()
    await model?.close()
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 120 })
  }
}

assert.equal(process.argv.length, 2, '此题只接收内置合成材料与内存替身，不接受外部路径、服务或凭据')
await checkDirectories(tmp, true)
const env = await versions(true)
const script = sha(await readFile(new URL(import.meta.url)))
const rows: Awaited<ReturnType<typeof trial>>[] = []
for (const swapped of [false, true]) {
  for (const input of ['image', 'null', 'captured'] as const) {
    const modes: Mode[] = swapped ? ['D3', 'local', 'B+'] : ['B+', 'local', 'D3']
    const results = []
    for (const mode of modes) results.push(await trial(input, swapped, mode))
    assert.deepEqual(results[0]!.facts, results[2]!.facts, '双方看到的事实不同')
    assert.deepEqual(results[0]!.trace, results[2]!.trace)
    rows.push(...results)
  }
  for (const mode of ['B+', 'D3']) {
    const copies = rows.filter((r) => r.swapped === swapped && r.mode === mode).map((r) => r.first)
    assert.equal(copies.length, 3)
    assert(copies.every(Boolean) && new Set(copies).size === 1, '选样之前的请求正文发生泄露或漂移')
  }
}
const output = join(tmp, 'v2-branch.json')
const stat = await lstat(output).catch((e) => {
  if (e.code !== 'ENOENT') throw e
})
assert(!stat || (stat.isFile() && stat.nlink === 1))
await writeFile(
  output,
  JSON.stringify({ input: 'synthetic-x64', service: 'in-memory-policy', env, script, limits, rows }, null, 2) +
    '\n'
)
console.table(
  rows.map(({ mode, input, swapped, trace, calls, bytes, verdict }) => ({
    mode,
    input,
    swapped,
    trace: trace.join(' → '),
    calls,
    bytes,
    verdict
  }))
)
console.log('18 轮。组内首包一致、两策略事实相同、原件摘要一致。只有规则和调试工具验收，不比较真实模型优劣。')
