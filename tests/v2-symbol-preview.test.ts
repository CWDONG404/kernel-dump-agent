import assert from 'node:assert/strict'
import test from 'node:test'
import { Collector } from '../src/main/v2/collector'
import { addSample, Journal, newCase } from '../src/main/v2/journal'
import { exerciseOpen } from '../src/main/v2/replay'
import { publicSymbolPreview, SymbolManagement } from '../src/main/v2/symbol-management'
import { MicrosoftFile, symbolHttp } from '../src/main/v2/symbol-source/network'
import type { PermissionPreview } from '../src/shared/v2/case'

function fixture() {
  const file = newCase('合成标识')
  const sample = addSample(file, {
    name: 'PRIVATE-SOURCE.dmp',
    path: 'PRIVATE-PATH',
    bytes: 0,
    modified: 0,
    stamp: '',
    sha256: ''
  })
  sample.moduleCoverage = 'complete'
  sample.open = { ref: 'E001', value: exerciseOpen('A') }
  sample.modules = [
    {
      id: 'm0',
      index: 0,
      name: 'ntoskrnl.exe',
      base: '0x1000',
      end: '0x201000',
      size: 0xabc000,
      timestamp: 0x0123abcd,
      loaded: true,
      attempted: false,
      checksum: 0,
      symbolState: 'deferred',
      symbolType: 'deferred',
      candidatePdbPath: 'PRIVATE-PDB'
    }
  ]
  const seen: PermissionPreview[] = []
  const service = new SymbolManagement(
    new Collector(new Journal(file)),
    'NEVER-READ',
    async (p) => {
      seen.push(p)
      return false
    },
    () => {}
  )
  return { file, sample, seen, service }
}

test('公开 PE 只查标识时明确展示规范化的十六进制路径，拒绝不读取缓存或联网', async (t) => {
  const network = t.mock.method(symbolHttp, 'get', async () => assert.fail('不能联网'))
  const { file, sample, service, seen } = fixture()
  await service.public(sample, new AbortController().signal)
  assert.equal(network.mock.callCount(), 0)
  assert.equal(file.evidence.length, 0)
  assert.equal(seen.length, 1)
  const preview = seen[0]!
  assert.equal(preview.kind, 'image')
  assert.deepEqual(preview.symbolAction, {
    purpose: 'metadata',
    paths: ['ntoskrnl.exe/0123ABCDabc000/ntoskrnl.exe']
  })
  assert.match(preview.detail, /分段/)
  assert.match(preview.detail, /另行/)
  assert.deepEqual(JSON.parse(preview.payload), {
    moduleName: 'ntoskrnl.exe',
    timeDateStamp: 0x0123abcd,
    sizeOfImage: 0xabc000
  })
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE|NEVER-READ/)
})

test('PDB 预览区分本机对照信息和会用于查询的文件名、GUID 与十六进制 Age', async (t) => {
  const network = t.mock.method(symbolHttp, 'get', async () => assert.fail('不能联网'))
  const { file, sample, service, seen } = fixture()
  const guid = '00112233445566778899AABBCCDDEEFF'
  const nt = sample.modules[0]!
  const symbol = { expectedFrom: 'dump' as const, pdbName: 'ntkrnlmp.pdb', pdbGuid: guid, pdbAge: 26 }
  Object.assign(nt, symbol)
  sample.modules.push({ ...nt, index: 1, id: 'm1', name: 'ndis.sys', pdbName: 'ndis.pdb', pdbAge: 1 })
  sample.modules.push({ ...nt, index: 2, id: 'm2', name: 'PRIVATE.sys', pdbName: 'PRIVATE.pdb' })
  await service.public(sample, new AbortController().signal)
  assert.equal(network.mock.callCount(), 0)
  assert.equal(file.evidence.length, 0)
  assert.equal(seen.length, 1)
  const preview = seen[0]!
  assert.equal(preview.kind, 'pdb')
  assert.deepEqual(preview.symbolScope, { target: 'A', epoch: 1 })
  assert.deepEqual(preview.symbolAction, {
    purpose: 'pdb',
    paths: ['ntkrnlmp.pdb/' + guid + '1a/ntkrnlmp.pdb', 'ndis.pdb/' + guid + '1/ndis.pdb']
  })
  assert.match(preview.detail, /moduleName.*本机/)
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE|NEVER-READ/)
  assert.deepEqual(JSON.parse(preview.payload), [
    { moduleName: 'ntoskrnl.exe', pdbName: 'ntkrnlmp.pdb', guid, age: 26 },
    { moduleName: 'ndis.sys', pdbName: 'ndis.pdb', guid, age: 1 }
  ])
})

test('标识分段、完整映像和 PDB 各自的初始路径与传输层吻合，两个 PE 操作不混为同一次授权', async (t) => {
  const requested: { url: string; range?: string }[] = []
  t.mock.method(symbolHttp, 'get', async (url: string, _signal: AbortSignal, range?: string) => {
    requested.push({ url, range })
    throw new Error('合成拦截')
  })
  const image = { moduleName: 'ntoskrnl.exe', timeDateStamp: 0xc90790d6, sizeOfImage: 0x1047000 }
  const pdb = {
    moduleName: 'ntoskrnl.exe',
    pdbName: 'ntkrnlmp.pdb',
    guid: '00112233445566778899AABBCCDDEEFF',
    age: 17
  }
  const identify = publicSymbolPreview({ purpose: 'metadata', input: image })
  const cache = publicSymbolPreview({ purpose: 'kernel', input: image })
  const symbols = publicSymbolPreview({ purpose: 'pdb', input: [pdb] })
  assert.equal(identify.kind, cache.kind)
  assert.equal(identify.payload, cache.payload)
  assert.equal(identify.symbolAction?.purpose, 'metadata')
  assert.equal(cache.symbolAction?.purpose, 'kernel')
  assert.deepEqual(identify.symbolAction?.paths, ['ntoskrnl.exe/C90790D61047000/ntoskrnl.exe'])
  assert.match(cache.detail, /完整映像.*不会执行/)
  const { signal } = new AbortController()
  await assert.rejects(new MicrosoftFile(image, signal, 'metadata').readRange(0, 8192), /合成拦截/)
  await assert.rejects(
    new MicrosoftFile(image, signal, 'kernel').readFile(async () => {}),
    /合成拦截/
  )
  await assert.rejects(
    new MicrosoftFile(pdb, signal, 'pdb').readFile(async () => {}),
    /合成拦截/
  )
  assert.deepEqual(
    requested.map((x) => x.range),
    ['bytes=0-8191', undefined, undefined]
  )
  assert.deepEqual(
    requested.map((x) => x.url),
    [identify, cache, symbols].map(
      (p) => 'https://msdl.microsoft.com/download/symbols/' + p.symbolAction!.paths[0]
    )
  )
})
