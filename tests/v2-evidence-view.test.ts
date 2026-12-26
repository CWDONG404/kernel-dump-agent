import assert from 'node:assert/strict'
import test from 'node:test'
import { addSample, Journal, newCase } from '../src/main/v2/journal'
import { lookupDestination, pdbIdentity } from '../src/renderer/v2/evidence-view'
import type { NativeModule } from '../src/shared/v2/native'

const guid = 'A'.repeat(32)
const nt: NativeModule = {
  id: 'm0',
  index: 0,
  name: 'ntoskrnl.exe',
  loaded: true,
  base: '0x1000',
  end: '0x2000',
  size: 4096,
  timestamp: 1,
  checksum: 0,
  symbolType: 'none',
  symbolState: 'not_attempted',
  attempted: false,
  pdbName: 'ntkrnlmp.pdb',
  pdbGuid: guid,
  pdbAge: 1
}
const command = {
  op: 'lookup',
  kind: 'field',
  name: '_IRP',
  field: 'Tail.Overlay.CurrentStackLocation',
  moduleId: 'm0'
}
const response = { op: 'lookup', ok: false, reason: '缺少可核验符号' }

function fixture() {
  const file = newCase('合成查询')
  const journal = new Journal(file)
  const info = { path: '', name: '合成', bytes: 0, modified: 0, stamp: '', sha256: '' }
  addSample(file, info).modules = [{ ...nt, name: 'Other.sys' }]
  const s = addSample(file, info)
  const source = { source: 'dbgeng', instance: 'engine-b', detail: '' } as const
  const row = journal.add('B', { ...source, title: '枚举模块', op: 'modules', coverage: 'partial' }, {})
  s.modules = [{ ...nt }]
  s.moduleRefs.m0 = row.id
  const e = journal.add(
    'B',
    { ...source, title: '查询符号', op: 'lookup', coverage: 'failed' },
    { command, response }
  )
  const raw = { caseId: file.id, ref: e.id, digest: e.digest, text: journal.raw(e.id) }
  return { file, s, e, raw, row }
}

test('同一模块编号按原样本、符号代及实例定位，单页部分缺失不抹去已核实模块', () => {
  const { file, e, raw } = fixture()
  const entry = lookupDestination(file, e, raw)
  assert.equal(entry?.target, 'B')
  assert.equal(entry?.module?.name, 'ntoskrnl.exe')
  assert.equal(entry?.query, '_IRP.Tail.Overlay.CurrentStackLocation')
  assert.equal(entry?.epoch, 1)
  assert.equal(file.evidence.length, 2)
})

test('切换案件或原文、读失败、人工或模型正文、非失败记录不生成查询入口', () => {
  const { file, e, raw } = fixture()
  for (const altered of [
    undefined,
    { ...raw, caseId: 'other' },
    { ...raw, ref: 'E001' },
    { ...raw, digest: 'other' }
  ])
    assert.equal(lookupDestination(file, e, altered), undefined)
  for (const source of ['manual', 'model', 'replay'] as const) {
    e.source = source
    assert.equal(lookupDestination(file, e, raw), undefined)
  }
  e.source = 'dbgeng'
  e.coverage = 'complete'
  assert.equal(lookupDestination(file, e, raw), undefined)
  e.coverage = 'failed'
  e.target = 'all'
  assert.equal(lookupDestination(file, e, raw), undefined)
})

test('符号代、实例或模块凭据变化时只能去原样本符号中心，不落到当前同编号模块', () => {
  for (const change of [
    ({ s }: ReturnType<typeof fixture>) => {
      s.epoch++
    },
    ({ s }: ReturnType<typeof fixture>) => {
      s.symbolSnapshot = { ref: 'E003', reason: '已撤销' }
    },
    ({ s }: ReturnType<typeof fixture>) => {
      s.modules[0]!.loaded = false
    },
    ({ s }: ReturnType<typeof fixture>) => {
      s.modules.push({ ...nt })
    },
    ({ s }: ReturnType<typeof fixture>) => {
      s.moduleRefs.m0 = 'E999'
    },
    ({ row }: ReturnType<typeof fixture>) => {
      row.instance = 'previous'
    },
    ({ row }: ReturnType<typeof fixture>) => {
      row.coverage = 'failed'
    },
    ({ row }: ReturnType<typeof fixture>) => {
      row.target = 'A'
    },
    ({ row }: ReturnType<typeof fixture>) => {
      row.source = 'manual'
    },
    ({ row }: ReturnType<typeof fixture>) => {
      row.epoch++
    },
    ({ file }: ReturnType<typeof fixture>) => {
      file.evidence.reverse()
    }
  ]) {
    const f = fixture()
    change(f)
    const entry = lookupDestination(f.file, f.e, f.raw)
    assert.equal(entry?.target, 'B')
    assert.equal(entry?.module, undefined)
    assert.ok(entry?.notice)
  }
})

test('无法确认请求或响应时降级，原文不会成为工具输入', () => {
  const { file, e, raw } = fixture()
  for (const text of [
    '{',
    'null',
    JSON.stringify({ command, error: '尚未打开' }),
    JSON.stringify({ command, response: { ...response, ok: true } }),
    JSON.stringify({ command, response: { ...response, op: 'modules' } }),
    ...[{ moduleId: 'm00' }, { op: 'open' }, { field: '..name' }, { name: '其他内容' }, { sample: 'A' }].map(
      (change) => JSON.stringify({ command: { ...command, ...change }, response })
    )
  ]) {
    const entry = lookupDestination(file, e, { ...raw, text })
    assert.equal(entry?.target, 'B')
    assert.equal(entry?.module, undefined)
  }
})

test('快照的标识冲突、候选匹配与引擎实载分别表达，缺候选身份时不虚构', () => {
  const snapshot = pdbIdentity({ ...nt, symbolState: 'mismatch' }, true)
  assert.equal(snapshot.expected, guid + ' / 1')
  assert.equal(snapshot.candidate, undefined)
  assert.match(snapshot.notice!, /快照未保留候选 GUID \/ Age/)
  assert.equal(snapshot.loading, '未记录已加载 PDB')
  const candidate = { ...nt, candidatePdbGuid: guid, candidatePdbAge: 1, candidatePdbPath: 'candidate.pdb' }
  assert.equal(pdbIdentity(candidate, false).loading, '未记录已加载 PDB')
  assert.equal(pdbIdentity({ ...candidate, candidatePdbAge: 2 }, false).candidate, guid + ' / 2')
  const matched = {
    ...candidate,
    symbolState: 'matched' as const,
    pdbPath: 'loaded.pdb',
    actualPdbGuid: guid,
    actualPdbAge: 1
  }
  assert.equal(pdbIdentity(matched, false).loading, '已核实加载')
  assert.doesNotMatch(pdbIdentity(matched, true).loading, /已核实加载/)
  assert.equal(pdbIdentity(matched, false, true).loading, '上次加载时已匹配')
  assert.doesNotMatch(pdbIdentity({ ...matched, actualPdbAge: 2 }, false).loading, /已核实加载/)
  assert.doesNotMatch(pdbIdentity({ ...matched, pdbPath: undefined }, false).loading, /已核实加载/)
  assert.match(pdbIdentity({ ...matched, symbolState: 'mismatch' }, false).loading, /冲突/)
})
