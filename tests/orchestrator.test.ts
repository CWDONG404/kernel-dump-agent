import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { AnalysisOrchestrator } from '../src/main/orchestrator'
import { SessionStore } from '../src/main/session-store'
import { localReport, sessionView } from '../src/main/session-view'
import { createExample } from '../src/main/example'
import { EXAMPLE_ID } from '../src/shared/constants'
import type { AnalysisEvent, KimiAnalysis } from '../src/shared/contracts'
import { fixedDump, fixedSettings } from './fixtures'

function latch() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

type Args = ConstructorParameters<typeof AnalysisOrchestrator>
const preset = { id: 'kimi-open-cn', name: 'fixture', baseUrl: 'https://example.invalid', defaultModel: 'demo' } as const
const local: Args[4] = {
  inspectDump: async () => fixedDump, cancel: () => {},
  run: async (_id, _dump, _cache, emit) => {
    await emit({ type: 'command.output', category: 'bugcheck', command: '.bugcheck',
      output: 'BugCheck 9F, {3, ffff800012340000, 0, 0}' })
    await emit({ type: 'command.output', category: 'modules', command: 'lm', output: 'not-selected.sys' })
    return fixedDump
  }
}
const result = (id: string) => {
  const analysis: KimiAnalysis = {
    summary: '合成的服务响应', rootCause: {
      title: '模块待查', confidence: 'high', explanation: '缺少信息', evidenceIds: [id]
    },
    hypotheses: [], contributingFactors: [], remediation: [], uncertainties: []
  }
  return { analysis, usage: { providerId: preset.id, model: 'demo' } }
}

async function prepare(t: TestContext, overrides: Partial<Args[4]> = {}, client?: Args[5]) {
  const dir = await mkdtemp(join(tmpdir(), 'kda-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const root = join(dir, 'sessions')
  const store = new SessionStore(root)
  const events: AnalysisEvent[] = []
  const bodies: string[] = []
  const service = new AnalysisOrchestrator(store, {
    getSettings: async () => fixedSettings, getKey: async () => 'unit-test',
    getPreset: () => preset, getModel: () => 'demo'
  }, join(dir, 'symbols'), event => events.push(event), { ...local, ...overrides },
  client ?? { analyze: async ({ body }) => { bodies.push(body); return result('ev-001') } })
  await service.initialize()
  async function settle() {
    const limit = Date.now() + 5_000
    while (service.busy && Date.now() < limit) await wait(5)
    assert.equal(service.busy, false, '后台任务未退出')
  }
  return { store, service, settle, events, bodies, root }
}

test('同步抢占任务，示例永不发送，索引不携带调试文本，删除只影响当前记录', async t => {
  const { service, store, settle, bodies } = await prepare(t)
  const first = service.start('one')
  await assert.rejects(service.start('two'), /正在运行/)
  const { id } = await first
  await assert.rejects(service.remove(id))
  await settle()
  assert.equal(store.list()[0]?.stopCode, '0x9f')
  assert.equal('evidence' in store.list()[0]!, false)
  const demo = await service.getCloudPreview(EXAMPLE_ID)
  assert.equal(demo.canSend, false)
  await assert.rejects(service.confirmCloud(EXAMPLE_ID, demo.previewId), /示例/)
  await service.declineCloud(id)
  assert.equal((await store.get(id))?.state, 'completed_local')
  assert.equal(bodies.length, 0)
  await assert.rejects(service.remove('../'), /无效/)
  await service.remove(id)
  assert.equal(store.list().length, 0)
  assert.equal(await store.get(id), null)
})

test('只发确认过的请求，引用核实后才提交结果，符号缺失限制置信度', async t => {
  const { service, settle, store, events, bodies } = await prepare(t)
  const { id } = await service.start('one')
  await settle()
  assert.equal((await store.get(id))?.state, 'awaiting_cloud_consent')
  const preview = await service.getCloudPreview(id, ['ev-001'])
  assert.equal(bodies.length, 0)
  await service.confirmCloud(id, preview.previewId)
  await settle()
  assert.deepEqual(bodies, [JSON.stringify(preview.request)])
  assert.doesNotMatch(bodies[0]!, /not-selected|ffff8000/)
  assert.equal((await store.get(id))?.report?.rootCause.confidence, 'medium')
  assert.deepEqual(events.filter(item => item.type === 'state.changed').map(item => item.detail),
    ['local_scanning', 'awaiting_cloud_consent', 'cloud_analyzing', 'verifying', 'completed_ai'])
  await assert.rejects(service.confirmCloud(id, preview.previewId))
})

test('拒绝引用本机存在但未选中的证据，保留本地报告', async t => {
  const { service, store, settle, events } = await prepare(t, {}, { analyze: async () => result('ev-002') })
  const { id } = await service.start('one')
  await settle()
  const preview = await service.getCloudPreview(id, ['ev-001'])
  await service.confirmCloud(id, preview.previewId)
  await settle()
  const session = await store.get(id)
  assert.equal(session?.state, 'completed_local')
  assert.equal(session?.report?.source, 'local')
  assert.ok(events.some(event => event.message.includes('超出所选证据')))
  await assert.rejects(service.confirmCloud(id, preview.previewId))
})

test('取消本地任务后迟到的引擎回调无法覆盖终态', async t => {
  const started = latch()
  const release = latch()
  const { service, store, settle } = await prepare(t, {
    run: async (...args) => { started.resolve(); await release.promise; return local.run(...args) },
    cancel: () => release.resolve()
  })
  const { id } = await service.start('one')
  await started.promise
  await service.cancel(id)
  await settle()
  assert.equal((await store.get(id))?.state, 'cancelled')
  assert.equal((await store.get(id))?.report, undefined)
})

test('取消云端复核回到可导出、可再次预览的本地报告', async t => {
  const started = latch()
  const { service, store, settle } = await prepare(t, {}, {
    analyze: async ({ signal }) => {
      started.resolve()
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      return result('ev-001')
    }
  })
  const { id } = await service.start('one')
  await settle()
  await service.confirmCloud(id, (await service.getCloudPreview(id)).previewId)
  await started.promise
  await service.cancel(id)
  await settle()
  assert.equal((await store.get(id))?.state, 'completed_local')
  assert.equal((await store.get(id))?.report?.source, 'local')
  assert.ok((await service.getCloudPreview(id)).canSend)
})

test('只有扩展路径或文件信息时不生成成功报告', async t => {
  const { service, store, settle } = await prepare(t, {
    run: async (_id, _dump, _cache, emit) => {
      await emit({ type: 'command.output', category: 'diagnostic', command: '.extpath', output: 'fixture' })
      return fixedDump
    }
  })
  const { id } = await service.start('one')
  await settle()
  assert.equal((await store.get(id))?.state, 'failed')
  assert.equal((await store.get(id))?.report, undefined)
})

test('会话写入串行化，重启恢复中断记录，损坏的文件保留原样', async t => {
  const { store, root } = await prepare(t)
  const id = randomUUID()
  const badId = randomUUID()
  await store.create(id, fixedDump)
  await store.create(badId, fixedDump)
  const event = createExample().events[0]!
  await Promise.all(Array.from({ length: 14 }, (_, i) => store.appendEvent(id, { ...event, sessionId: id, id: String(i) })))
  const invalid = join(root, badId, 'session.json')
  await writeFile(invalid, '{')
  const reopened = new SessionStore(root)
  await reopened.initialize()
  assert.equal(reopened.list().length, 1)
  const session = await reopened.get(id)
  assert.equal(session?.events.length, 14)
  assert.equal(session?.state, 'failed')
  assert.equal(await readFile(invalid, 'utf8'), '{')
})

test('页面默认拿不到本地文件路径、旧推理文本以及原始地址', () => {
  const session = createExample()
  session.dump = fixedDump
  session.events.push({ ...session.events[0]!, type: 'reasoning.delta', message: 'hidden-thought' })
  const view = sessionView(session)
  assert.equal(view.dump.path, '')
  assert.equal(view.dump.fingerprint, '')
  assert.equal(view.report?.bugcheck.parameters[0], '0x3')
  assert.doesNotMatch(JSON.stringify(view), /hidden-thought|ffffa104|C:\\\\Dumps/)
  assert.match(JSON.stringify(session), /ffffa104/)
})

test('持续读取同一会话时，90 条事件全部写入且每个读取者看到的进度单调递增', async t => {
  const { store } = await prepare(t)
  const id = randomUUID()
  await store.create(id, fixedDump)
  const event = createExample().events[0]!
  let writing = true
  const writer = async () => {
    try {
      for (let n = 0; n < 90; n++) {
        await store.appendEvent(id, { ...event, sessionId: id, id: String(n) })
      }
    } finally { writing = false }
  }
  const reader = async () => {
    let last = 0
    do {
      const session = await store.get(id)
      assert.ok(session && session.events.length >= last)
      last = session.events.length
    } while (writing)
  }
  const all = await Promise.allSettled([writer(), ...Array.from({ length: 8 }, reader)])
  for (const result of all) if (result.status === 'rejected') throw result.reason
  assert.deepEqual((await store.get(id))?.events.map(item => item.id), Array.from({ length: 90 }, (_, n) => String(n)))
})

test('多轮结束后重开会话，保留本地判断和复核轨迹，两份共用脱敏证据', async t => {
  const log: string[] = []
  const { store, service, settle, root } = await prepare(t, {}, {
    analyze: async () => { throw new Error('不应走单次复核') },
    completeJson: async ({ body }) => {
      log.push(body)
      const reply = result('ev-002')
      const decision = log.length === 1
        ? { action: 'read_evidence', evidenceIds: ['ev-002'] }
        : { action: 'finish', analysis: reply.analysis }
      return { value: { decision }, usage: { ...reply.usage, totalTokens: 8 } }
    }
  })
  const { id } = await service.start('one')
  await settle()
  const before = (await store.get(id))!.report!
  const preview = await service.getCloudPreview(id, ['ev-001', 'ev-002'], 'loop')
  assert.equal(preview.mode, 'loop')
  assert.equal(preview.maxRounds, 2)
  await service.confirmCloud(id, preview.previewId)
  await settle()
  assert.equal(log.length, 2)
  assert.equal(log[0], JSON.stringify(preview.request))
  assert.doesNotMatch(log[0]!, /not-selected\.sys/)
  assert.match(log[1]!, /not-selected\.sys/)
  const reopened = new SessionStore(root)
  await reopened.initialize()
  const session = (await reopened.get(id))!
  assert.equal(session.state, 'completed_ai')
  assert.equal(session.report!.apiUsage?.totalTokens, 16)
  assert.equal(session.report!.review?.rounds.length, 2)
  assert.deepEqual(localReport(session), { ...before, apiUsage: undefined, review: undefined })
  assert.equal(session.localAssessment && 'evidence' in session.localAssessment, false)
  const view = sessionView(session)
  assert.equal(view.localAssessment?.summary, before.summary)
  assert.notEqual(view.localAssessment?.summary, view.report?.summary)
  assert.doesNotMatch(JSON.stringify(view), /ffff800012340000|C:\\\\Dumps/)
  assert.doesNotMatch(JSON.stringify(session.events), /not-selected\.sys|evidence_id|authorization|unit-test/i)
  assert.deepEqual(session.events.filter(e => e.round).map(e => e.round?.round), [1, 2])
})

test('第二轮失败时保留完整的本地判断，能够重新预览但不会自行重试', async t => {
  let calls = 0
  const { store, service, settle } = await prepare(t, {}, {
    analyze: async () => result('ev-001'),
    completeJson: async () => {
      if (++calls === 2) throw new Error('HTTP 503 private-echo')
      return { value: { decision: { action: 'read_evidence', evidenceIds: ['ev-002'] } }, usage: result('').usage }
    }
  })
  const { id } = await service.start('local')
  await settle()
  const before = (await store.get(id))!.report
  await service.confirmCloud(id, (await service.getCloudPreview(id, ['ev-001','ev-002'], 'loop')).previewId)
  await settle()
  assert.equal(calls, 2)
  const session = (await store.get(id))!
  assert.equal(session.state, 'completed_local')
  assert.match(session.events.find(e => e.type === 'warning')!.message, /HTTP 503/)
  assert.doesNotMatch(JSON.stringify(session.events), /private-echo/)
  assert.deepEqual(session.report, before)
  assert.ok((await service.getCloudPreview(id, ['ev-001'], 'single')).canSend)
})

test('多轮复核中止时迟到决策不会发出另一轮请求，也不会改变本地报告', async t => {
  let calls = 0
  const started = latch()
  const { store, service, settle } = await prepare(t, {}, {
    analyze: async () => result('ev-001'),
    completeJson: async ({ signal }) => {
      calls++
      started.resolve()
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      return { value: { decision: { action: 'read_evidence', evidenceIds: ['ev-002'] } }, usage: result('').usage }
    }
  })
  const { id } = await service.start('one')
  await settle()
  const preview = await service.getCloudPreview(id, ['ev-001','ev-002'], 'loop')
  await service.confirmCloud(id, preview.previewId)
  await started.promise
  await service.cancel(id)
  await settle()
  assert.equal(calls, 1)
  assert.equal((await store.get(id))!.state, 'completed_local')
  assert.equal((await store.get(id))!.report?.source, 'local')
  await assert.rejects(service.confirmCloud(id, preview.previewId))
})

test('重选只沿用上次范围。失败保留原复核，成功覆盖意见但保留最初本地判断', async t => {
  let attempts = 0
  const { service, store, settle } = await prepare(t, {}, {
    analyze: async ({ body }) => {
      attempts++
      assert.doesNotMatch(body, /上一份意见|合成的服务响应/)
      if (attempts === 2) throw new Error('HTTP 503')
      const reply = result(attempts === 1 ? 'ev-002' : 'ev-001')
      reply.analysis.summary = attempts === 1 ? '上一份意见' : '重新复核的判断'
      return reply
    }
  })
  const { id } = await service.start('retry')
  await settle()
  const initial = (await store.get(id))!.report!
  const first = await service.getCloudPreview(id, ['ev-002'])
  await service.confirmCloud(id, first.previewId)
  await settle()
  const prior = (await store.get(id))!
  assert.equal(prior.report?.summary, '上一份意见')
  const next = await service.getCloudPreview(id)
  assert.deepEqual(next.selectedIds, ['ev-002'])
  assert.equal(attempts, 1)
  await service.confirmCloud(id, next.previewId)
  await settle()
  const failed = (await store.get(id))!
  assert.equal(failed.state, 'completed_ai')
  assert.deepEqual(failed.report, prior.report)
  assert.deepEqual(failed.localAssessment, prior.localAssessment)
  assert.ok(failed.events.some(e => e.message.includes('已保留上次复核结果。HTTP 503')))
  await assert.rejects(service.confirmCloud(id, next.previewId))
  const changed = await service.getCloudPreview(id, ['ev-001'])
  await service.confirmCloud(id, changed.previewId)
  await settle()
  const latest = (await store.get(id))!
  assert.equal(latest.report?.summary, '重新复核的判断')
  assert.deepEqual(latest.report?.review?.allowedIds, ['ev-001'])
  assert.equal(localReport(latest)?.summary, initial.summary)
  assert.deepEqual(latest.localAssessment, prior.localAssessment)
  assert.equal(attempts, 3)
})

test('重选后取消复核，迟到的回复不能覆盖已有的两份报告', async t => {
  const started = latch()
  let calls = 0
  const { service, store, settle } = await prepare(t, {}, {
    analyze: async ({ signal }) => {
      if (calls++ === 0) return result('ev-001')
      started.resolve()
      await new Promise<void>(done => signal.addEventListener('abort', () => done(), { once: true }))
      const unexpected = result('ev-001')
      unexpected.analysis.summary = '不应写入'
      return unexpected
    }
  })
  const { id } = await service.start('cancel')
  await settle()
  await service.confirmCloud(id, (await service.getCloudPreview(id)).previewId)
  await settle()
  const prior = (await store.get(id))!
  await service.confirmCloud(id, (await service.getCloudPreview(id)).previewId)
  await started.promise
  await service.cancel(id)
  await settle()
  const restored = (await store.get(id))!
  assert.equal(restored.state, 'completed_ai')
  assert.deepEqual(restored.report, prior.report)
  assert.deepEqual(restored.localAssessment, prior.localAssessment)
  assert.ok(restored.events.at(-1)?.message.includes('保留上次复核结果'))
})
