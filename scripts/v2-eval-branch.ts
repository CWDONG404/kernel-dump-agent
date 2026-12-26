// 此验收题只测在分支条件改变时能否选择不同的第二份样本。绝不把结果当成故障命中率。
import assert from 'node:assert/strict'
import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Investigator, limits } from '../src/main/v2/agent'
import { EnginePool } from '../src/main/v2/bridge'
import { Collector } from '../src/main/v2/collector'
import { hashFile, inspect } from '../src/main/v2/files'
import { addSample, Journal, newCase } from '../src/main/v2/journal'
import { peerFixture } from '../src/main/v2/lab-fixture.mjs'
import { checkDirectories } from '../src/main/v2/symbol-source/identity'
import { menuFor, type Plan } from '../src/main/v2/planning'
import { type Turn } from '../src/shared/v2/case'
import { fresh, simulatedGateway, type SyntheticInput } from './v2-harness'
import type { ModelGateway } from '../src/main/v2/models'
import { service } from './v2-eval/service'
import { project, versions } from './v2-eval/material'
import { sha } from './eval-lab/schema'
import {
  branchOptions,
  branchContext,
  expectedTarget,
  goal,
  grantFor,
  order,
  registered,
  type Branch,
  type BranchContext,
  type Mode
} from './v2-eval/branch-design'
import { scoreBranch, fingerprint, type Offered, type Observed } from './v2-eval/branch-score'
import { summarizeBranches } from './v2-eval/branch-summary'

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
const tmp = join(project, '.tmp')
interface Run {
  root: string
  question: boolean
  baseline: Map<string, string>
  external?: ModelGateway
}
async function trial(run: Run, design: Branch, mode: Mode, round: number) {
  const { input, swapped, expected } = design
  const workspace = await mkdtemp(join(run.root, 'peer-x64-'))
  const pool = new EnginePool({ exe: join(project, 'resources/native/dump-engine.exe'), scratch: workspace })
  const file = newCase('TRACE_PRIVATE')
  const journal = new Journal(file)
  const collector = new Collector(journal, { pool })
  const model = mode === 'local' || run.external ? undefined : await simulatedGateway(policy)
  const previews: BranchContext[] = [],
    plans: Observed[] = [],
    offered: Offered[] = []
  const grant = grantFor(run.question)
  let active: Turn | undefined
  let invalidProjection: Error | undefined
  const gateway = mode === 'local' ? undefined : (run.external ?? model?.model)
  const agent = new Investigator(collector, {
    model: gateway,
    update: (t) => {
      active = t
    },
    consent: async (p) => {
      if (!gateway || p.kind !== 'model' || !active) return false
      try {
        const ctx = branchContext(p.payload, run.question)
        if (!previews.length) {
          const key = mode + '/' + swapped
          if (
            ctx.observations.length ||
            ctx.alignments.length ||
            (run.baseline.has(key) && run.baseline.get(key) !== ctx.sha256)
          )
            throw Error('首包不一致')
          run.baseline.set(key, ctx.sha256)
        }
        const choices = menuFor(file, active, limits.actions - active.actions, grant.fields.question)
        offered.push(new Map(choices.map((c) => [c.id, c.items.map((o) => fingerprint(o.action))])))
        previews.push(ctx)
        return true
      } catch (error) {
        invalidProjection =
          error instanceof Error && error.message.startsWith('投影格式错误')
            ? error
            : Error('合成分支投影或首包一致性检查失败，已拒绝发送')
        return false
      }
    },
    observe: (r) => plans.push(r)
  })
  const fixtures = [peerFixture(input), peerFixture('relocated'), peerFixture('same-site')]
  if (swapped) fixtures.splice(1, 2, fixtures[2]!, fixtures[1]!)
  const digests = fixtures.map(sha)
  try {
    const started = Date.now()
    for (const [i, data] of fixtures.entries()) {
      const path = join(workspace, 'TRACE_PRIVATE_' + i + '.dmp')
      await writeFile(path, data, { flag: 'wx' })
      addSample(file, await inspect(path))
    }
    await collector.initial(file.samples, fresh())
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
    assert.deepEqual(
      file.samples.map((s) => s.file.sha256),
      digests
    )
    // 本机已知异常参数。首轮模型投影不含原始地址，待本机实读范围和可读性后才有目标分类。
    const initialMs = Date.now() - started
    const start = file.evidence.length
    const turn = await agent.ask(
      {
        scope: 'all',
        goal,
        method: mode === 'local' ? 'local' : 'model',
        strategy: mode === 'local' ? 'D3' : mode,
        grant: gateway ? grant : undefined
      },
      fresh()
    )
    if (invalidProjection) throw invalidProjection
    const score = scoreBranch(journal, turn, start, design, mode, previews, plans, offered, model?.bodies)
    // 原有替身与本机规则始终强断言。外部规划结果单独计分，不使用预登记路径改写模型行为。
    const strict = !run.external || mode === 'local'
    if (strict) {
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
      actual.forEach((e, i) => {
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
      assert(score.pass, mode + ' · ' + input + ' · ' + score.stopKind)
    }
    for (const [i, s] of file.samples.entries()) assert.equal(await hashFile(s.file, fresh()), digests[i])
    // 先冻结评分。再用本地规则补齐遗漏，只度量可以复用多少记录，补救成功绝不回填模型成绩。
    const prior = file.samples.filter((s) => s.fault?.value.detailed).map((s) => ({ sample: s.id, ref: s.fault!.ref }))
    const repeat = await agent.ask({ scope: 'all', goal, method: 'local', strategy: 'D3' }, fresh())
    if (strict) assert.equal(repeat.actions, 0, '已取得的资料不能重复收费')
    const kept = prior.every((t) => file.samples.some((s) => s.id === t.sample && s.fault?.ref === t.ref))
    const cache = {
      checked: prior.length,
      kept,
      actions: repeat.actions,
      calls: repeat.calls,
      path: repeat.steps.flatMap((s) => (s.action ? [s.action.sample + '.' + s.action.op] : [])),
      complete: expected.every((id) => file.samples.find((s) => s.id === id)?.fault?.value.detailed)
    }
    if (strict) assert(kept && cache.complete && !cache.calls)
    return {
      mode,
      ...design,
      round,
      question: run.question,
      files: digests,
      initialMs,
      cache,
      ...score
    }
  } finally {
    pool.close()
    await model?.close()
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 120 })
  }
}

export type BranchTrial = Awaited<ReturnType<typeof trial>>
async function buildIdentity() {
  const environment = await versions(true)
  const files = [
    './v2-eval-branch.ts',
    './v2-eval/branch-design.ts',
    './v2-eval/branch-score.ts',
    './v2-eval/branch-summary.ts'
  ]
  const hashes = await Promise.all(files.map(async (file) => sha(await readFile(new URL(file, import.meta.url)))))
  return { env: environment, script: hashes[0], code: sha(JSON.stringify(hashes)) }
}

export async function runExperiment(args: string[]) {
  const opts = branchOptions(args)
  const design = registered()
  const build = await buildIdentity()
  const grant = grantFor(opts.question)
  const pin = sha(JSON.stringify([build, design, goal, grant, limits, opts.local ?? null]))
  if (opts.pin && opts.pin !== pin) throw Error('分支评测指纹不符，未启动会话或模型')
  await checkDirectories(tmp, true)
  const root = await mkdtemp(join(tmp, 'branch-run-'))
  try {
    const external = opts.local ? await service(root, opts.local) : undefined
    try {
      const probes = (await external?.model.getSettings())?.capabilities
      const run: Run = { root, question: opts.question, external: external?.model, baseline: new Map() }
      const rows: BranchTrial[] = []
      for (let round = 1; round <= opts.repeat; round++) {
        for (const d of design) {
          const results: BranchTrial[] = []
          for (const mode of order(round, d.swapped)) results.push(await trial(run, d, mode, round))
          assert.deepEqual(results[0]!.files, results[2]!.files, '两策略合成原件不同')
          if (!external) {
            assert.deepEqual(results[0]!.facts, results[2]!.facts, '双方看到的事实不同')
            assert.deepEqual(results[0]!.trace, results[2]!.trace)
          }
          rows.push(...results)
        }
        for (const swapped of [false, true])
          for (const mode of ['B+', 'D3']) {
            const copies = rows
              .filter((r) => r.round === round && r.swapped === swapped && r.mode === mode)
              .map((r) => r.first)
            assert.equal(copies.length, 3)
            if (!external)
              assert(copies.every(Boolean) && new Set(copies).size === 1, '选样之前的请求正文发生泄露或漂移')
          }
      }
      assert.deepEqual(await buildIdentity(), build, '评测期间代码或引擎发生变化，已丢弃本次结果')
      const summary = summarizeBranches(rows)
      if (!external) assert(summary.initialBlind && summary.paired.every((p) => p.comparable))
      return {
        schema: 2,
        input: 'synthetic-x64',
        service: external ? 'loopback' : 'in-memory-policy',
        ...build,
        pin,
        limits,
        grant,
        expectedTarget,
        repeat: opts.repeat,
        probe: probes
          ? {
              protocol: probes.protocol,
              tools: probes.tools,
              structured: probes.structured,
              jsonMode: probes.jsonMode,
              probes: probes.probes
            }
          : null,
        modelFingerprint: opts.local ? sha(JSON.stringify(opts.local)) : null,
        questionMode: opts.question ? 'fixed-peer-A' : 'intent-only',
        scope: opts.question ? '固定合成问题指明 A。' : '仅问题类型，规划器未获知指定起点，A 为评测约定。',
        assessment: '只核对选择、取证、引用和停止，不给模型解释作语义评分。实际故障数为零。',
        rows,
        summary,
        allPassed: rows.every((r) => r.pass)
      }
    } finally {
      await external?.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 120 })
  }
}

async function saveReport(args: string[]) {
  const report = await runExperiment(args)
  const { rows, summary, pin } = report
  const external = report.service === 'loopback'
  const name = external
    ? summary.question
      ? 'v2-branch-local-question.json'
      : 'v2-branch-local.json'
    : 'v2-branch.json'
  const output = join(tmp, name)
  const stat = await lstat(output).catch((e) => {
    if (e.code !== 'ENOENT') throw e
  })
  assert(!stat || (stat.isFile() && stat.nlink === 1))
  await writeFile(output, JSON.stringify(report, null, 2) + '\n')
  console.table(
    rows.map(({ round, mode, input, swapped, path, calls, bytes, stopKind, pass }) => ({
      round,
      mode,
      input,
      swapped,
      path: path.join(' → '),
      calls,
      bytes,
      stopKind,
      pass
    }))
  )
  console.table(
    summary.byMode.map((s) => ({
      mode: s.mode,
      contract: s.contract.hits + '/' + s.contract.total,
      nextAfterA: s.nextAfterA.hits + '/' + s.nextAfterA.total,
      calls: s.calls,
      actions: s.actions,
      inputTokens: s.inputTokens,
      outputTokens: s.outputTokens
    }))
  )
  console.log(rows.length + ' 轮。' + report.scope + ' ' + report.assessment)
  console.log(external ? '回环模式，未命中也会保留记录。' : '内存规则替身与本地规则，不比较模型优劣。')
  console.log('结果 .tmp/' + name + ' · 指纹 ' + pin)
  if (!report.allPassed || !summary.initialBlind || !summary.paired.every((p) => p.comparable)) process.exitCode = 1
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  if (args.length === 1 && args[0] === '--help') {
    console.log('默认规则替身，生成 3 个分支、2 种顺序、3 条路径共 18 轮。--repeat 1..10 交错重复，可选 --pin 指纹。')
    console.log('仅回环模型须同时指定 --local-model http://127.0.0.1:端口/v1 --model 模型名 --allow-synthetic。')
    console.log('原生 Ollama 另加 --ollama-native，地址使用 http://127.0.0.1:端口。只应使用已确认不会外转的本机服务。')
    console.log('每轮完整实验最多 36 次案件请求，能力探测单列。--synthetic-question 另允许固定合成问题原文，结果分开统计。')
  } else {
    try {
      await saveReport(args)
    } catch (error) {
      if (!args.length) throw error
      console.error('分支试验未完成。请核对 --help、预登记指纹、原生环境、投影范围和指定回环服务的能力。')
      process.exitCode = 2
    }
  }
}
