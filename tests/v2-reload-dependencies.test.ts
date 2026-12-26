import assert from 'node:assert/strict'
import test from 'node:test'
import { practice } from '../scripts/v2-harness'
import { reloadDependencies } from '../src/main/v2/reload-dependencies'
import type { NativeLookup } from '../src/shared/v2/native'

async function scene() {
  const { file } = await practice()
  const s = file.samples[1]!
  const first = s.modules[0]!
  // 此处只测依赖选取。256 个已匹配模块不能导致 256 次强制重载。
  s.modules = Array.from({ length: 256 }, (_, i) => ({
    ...first,
    id: 'm' + i,
    index: i,
    name: i ? 'Example' + i + '.sys' : 'ntoskrnl.exe',
    symbolState: 'matched' as const
  }))
  s.stacks = []
  s.power!.value.layers = s.power!.value.layers.slice(0, 1)
  const add = (id: number, kind: NativeLookup['kind'] = 'field') => {
    s.lookups.push({ ref: 'E' + (100 + id), value: { moduleId: 'm' + id, kind, name: 'Fixture', field: 'Value' } })
  }
  return { s, add }
}

test('先保留电源所需的内核和活动层、已知回调，再按私有查询新旧顺序限量恢复', async () => {
  const { s, add } = await scene()
  const active = s.power!.value.layers[0]!
  active.completionModuleId = 'm8'
  for (let id = 20; id <= 80; ++id) add(id)
  const deps = reloadDependencies(s)
  assert.equal(deps.size, 12)
  assert.deepEqual(
    [...deps.keys()],
    ['m0', 'm1', 'm8', 'm80', 'm79', 'm78', 'm77', 'm76', 'm75', 'm74', 'm73', 'm72']
  )
  assert.equal(deps.get('m0'), 'scene')
  assert.equal(deps.get('m1'), 'scene')
  assert.equal(deps.get('m8'), 'support')
})

test('只恢复已加载且已匹配的依赖，重复查询只算一次，PE 导出不要求 PDB', async () => {
  const { s, add } = await scene()
  s.modules[0]!.symbolState = 'exports'
  s.modules[1]!.symbolState = 'deferred'
  s.modules[101]!.loaded = false
  s.modules[102]!.symbolState = 'mismatch'
  add(99)
  for (let i = 0; i < 12; ++i) add(100)
  add(101)
  add(102)
  add(103, 'export')
  add(104, 'type')
  assert.deepEqual([...reloadDependencies(s).keys()], ['m104', 'm100'])
})

test('异常现场的指令模块与访问目标分开，目标失去类型不能掩盖已核实的故障位置', async () => {
  const { s, add } = await scene()
  const ref = s.power!.ref
  delete s.power
  s.open!.value.code = 0x7e
  s.fault = {
    ref,
    value: {
      ip: s.modules[44]!.base,
      mapping: 'unique',
      moduleId: 'm44',
      detailed: true,
      targetMapping: 'unique',
      targetModuleId: 'm55'
    }
  }
  add(44)
  const deps = reloadDependencies(s)
  assert.equal(deps.get('m44'), 'scene')
  assert.equal(deps.get('m55'), 'support')
  assert.equal(deps.get('m0'), 'support')
  assert.equal(deps.size, 3)
})
