import assert from 'node:assert/strict'
import { test } from 'node:test'
import { allowance, practice } from '../scripts/v2-harness'
import { preparePlan } from '../src/main/v2/planning'
import { activeSite } from '../src/shared/v2/handoff'
import type { CaseFile, Turn, AskScope } from '../src/shared/v2/case'

function packet(file: CaseFile, scope: AskScope) {
  const turn: Turn = {
    scope,
    id: 'synthetic',
    at: '',
    goal: '检查其他模块',
    method: 'model',
    strategy: 'D3',
    startVersion: 1,
    endVersion: 1,
    hypotheses: [],
    steps: [],
    refs: [],
    answer: '',
    stop: '',
    calls: 0,
    actions: 0,
    elapsedMs: 0
  }
  const plan = preparePlan(file, turn, { ...allowance.fields, names: true }, true, 8)
  return JSON.parse(plan.request.user).samples[0]
}

test('模型目录与事实不可把同一符号代的类型查询当作映像凭据', async () => {
  const { file, journal } = await practice()
  const s = file.samples[1]!
  const match = activeSite(s)!
  const name = match.module.name
  assert(packet(file, s.id).modules.some((m: { name: string }) => m.name === name))
  const overlay = journal.add(
    s.id,
    { op: 'lookup', source: 'replay', coverage: 'complete', title: '', detail: '' },
    {}
  )
  s.moduleRefs[match.module.id] = overlay.id
  const view = packet(file, s.id)
  assert(!view.modules.some((m: { name: string }) => m.name === name))
  assert.equal(view.power.layers.find((l: { at: number }) => l.at === match.layer.index).module, undefined)
})

test('即使两个样本均已授权也要先拒绝互换的引用，不能删掉编号继续发送', async () => {
  const { file } = await practice()
  const a = file.samples[1]!,
    b = file.samples[2]!
  a.moduleRefs.m1 = b.moduleRefs.m1!
  assert.throws(() => packet(file, 'BC'), /范围/)
  assert.throws(() => packet(file, 'all'), /范围/)
})

test('即使模块编号有效，DriverStart 不能对应其基址时也不投影成请求参与者', async () => {
  const { file } = await practice()
  const s = file.samples[1]!
  const site = activeSite(s)!.layer
  const layer = () => packet(file, s.id).power.layers.find((l: { at: number }) => l.at === site.index)
  assert(layer().module)
  site.driverStart = '0x2000'
  assert.equal(layer().module, undefined)
})

test('追加电源状态需匹配详查凭据，不能只信缓存中的 detailed', async () => {
  const { file, journal } = await practice()
  const s = file.samples[1]!
  const site = activeSite(s)!.layer
  site.powerStateType = 'device'
  site.targetState = 4
  s.power!.value.detailed = true
  const target = () => packet(file, s.id).power.layers.find((l: { at: number }) => l.at === site.index).target
  assert.equal(target(), undefined)
  const record = journal.add(
    s.id,
    { op: 'powerDetails', source: 'replay', coverage: 'complete', title: '', detail: '' },
    {}
  )
  s.power!.ref = record.id
  assert.equal(target(), 'D3')
  record.epoch--
  assert.equal(target(), undefined)
})
