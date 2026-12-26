import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { allowance, simulatedGateway } from '../scripts/v2-harness'
import { locateEngine } from '../src/main/v2/enhancement'
import { bindLocalProbe, localWorker } from '../src/main/v2/files'
import { Vault } from '../src/main/v2/vault'
import { Workspace, type Host } from '../src/main/v2/workspace'
import { current, type CaseFile, type IndexRow } from '../src/shared/v2/case'

const keyring = { seal: (s: string) => Buffer.from(s), open: (b: Uint8Array) => Buffer.from(b).toString() }
const host: Host = {
  choose: async () => [], output: async () => true, locate: () => {}, license: async () => {}, enhance: async () => undefined
}
const base = resolve('resources/native')

test('实读演练全流程 · 本机 DbgEng 初查、重开历史、访问目标追问、模型授权与清理', async t => {
  const root = resolve('.tmp')
  await mkdir(root, { recursive: true })
  const dir = await mkdtemp(join(root, 'kda-lab-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
  const runtime = await locateEngine(base, dir)
  const probe = localWorker(runtime.exe)
  bindLocalProbe(probe.check)
  t.after(() => probe.close())
  const { model, bodies, close } = await simulatedGateway()
  t.after(close)
  let dialogs = 0
  const start = () => new Workspace(dir, new Vault<CaseFile, IndexRow>(join(dir, 'history.sqlite'), keyring),
    model, { ...host, choose: async () => { dialogs++; return [] } }, () => {}, runtime)
  let w = start()
  try {
    const initial = await w.request({ op: 'labSample' })
    assert.ok(initial.ok, initial.detail)
    const first = w.snapshot().file!
    const id = first.id
    assert.deepEqual(first.samples.map(s => s.open?.value.code), [0x7e, 0x7e])
    assert.equal(first.samples[0]!.fault!.value.ip, first.samples[1]!.fault!.value.ip)
    for (const s of first.samples) {
      assert.equal(s.fault!.value.targetClass, undefined)
      assert.equal(s.modules.find(m => m.id === s.fault?.value.moduleId)?.name, 'ExampleIO.sys')
      assert.equal(first.evidence.find(e => e.id === s.open!.ref)?.source, 'dbgeng')
    }
    assert.equal(first.evidence.some(e => e.source === 'replay'), false)
    assert.equal(bodies.length, 0)
    assert.ok((await w.request({ op: 'rename', title: '测试改名' })).ok)
    w.close()
    w = start()
    assert.equal(w.snapshot().history[0]?.lab, 'access-v1')
    assert.ok((await w.request({ op: 'open', id })).ok)
    const file = w.snapshot().file!
    assert.equal(file.lab, 'access-v1')
    assert.equal(file.replay, undefined)
    const path = file.samples[0]!.file.path
    assert.equal((await w.drop([path], false)).ok, false)
    assert.equal((await w.drop([join(dir, 'blocked.dmp')], true)).ok, false)
    assert.equal((await w.request({ op: 'pick', append: true })).ok, false)
    for (const op of ['relink', 'addPdb', 'addRoot', 'download'])
      assert.equal((await w.request({ op, sample: 'A' })).ok, false)
    assert.equal(dialogs, 0)
    assert.equal(w.snapshot().preview, undefined)
    const past = file.evidence.length
    const asked = await w.request({ op: 'ask', input: { goal: '补查访问目标', scope: 'all', method: 'local', strategy: 'D3' } })
    assert.ok(asked.ok, asked.detail)
    assert.deepEqual(file.samples.map(s => s.fault?.value.targetClass), ['kernel', 'zero'])
    assert.deepEqual(file.samples.map(s => s.fault?.value.targetMapping), ['unique', 'missing'])
    assert.deepEqual(file.samples.map(s => s.fault?.value.targetPage), ['unavailable', 'not_checked'])
    for (const s of file.samples) {
      const e = file.evidence.slice(past).find(e => e.id === s.fault!.ref)
      assert.equal(e?.source, 'dbgeng')
      assert.match(w.raw(id, e!.id), /targetClass/)
    }
    assert.ok(current(file)?.pairs[0]?.conflicts.some(reason => reason.includes('访问目标')))
    const report = w.report(id, {})
    assert.match(report.summary, /^【实读演练】.*合成转储/)
    assert.match(report.html, /实读演练 · 合成转储/)
    assert.doesNotMatch(report.html + report.summary, /合成回放|lab-samples/)
    assert.equal(bodies.length, 0)
    const pending = w.request({ op: 'ask', input: { goal: '比较', scope: 'all', method: 'model', strategy: 'D3', grant: allowance } })
    for (let i = 0; !w.snapshot().preview && i < 200; i++) await delay(10)
    const preview = w.snapshot().preview!
    assert.equal(preview.kind, 'model')
    assert.match(preview.payload, /synthetic/)
    assert.doesNotMatch(preview.payload, /lab-samples|合成-A|合成-B/)
    assert.ok((await w.request({ op: 'consent', id: preview.id, allow: false })).ok)
    await pending
    assert.equal(bodies.length, 0)
    assert.equal(file.grant, undefined)
    assert.ok((await w.request({ op: 'home' })).ok)
    const removed = await w.request({ op: 'remove', id })
    assert.ok(removed.ok, removed.detail)
    assert.equal(w.snapshot().history.length, 0)
    assert.equal(existsSync(dirname(path)), false)
  } finally {
    w.close()
  }
})
