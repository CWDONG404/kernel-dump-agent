import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { link, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fresh } from '../scripts/v2-harness'
import { addSample, newCase, summary } from '../src/main/v2/journal'
import { createLab, removeLab, verifyLab } from '../src/main/v2/lab'
import { faultAccessFixture, fixtureDump } from '../src/main/v2/lab-fixture.mjs'
import { ModelGateway } from '../src/main/v2/models'
import { Vault } from '../src/main/v2/vault'
import { Workspace, type Host } from '../src/main/v2/workspace'
import type { CaseFile, IndexRow } from '../src/shared/v2/case'

const host: Host = {
  choose: async () => [], output: async () => true, locate: () => {}, license: async () => {}, enhance: async () => undefined
}
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const hashes = [
  '97db95443efe31549041d8f9f905719120d2743c7834102a2b2c494bed1b0bf5',
  '53ad4a611612b44484eacadc820e79d7742cb254685cf93f30a940c7f049291b'
]

async function temp(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'kda-lab-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
  return dir
}

test('调入失败合成对照固定字节，文件与历史身份只能绑定当前演练', async t => {
  const dir = await temp(t)
  const file = await createLab(dir, fresh(), 'page-io-v1')
  assert.deepEqual(file.samples.map(s=>s.file.sha256),[
    '4aae7f2457214ed9ab8c76bab5fa251525a499a202cf5b5356273efb7301348a',
    '32b1e26d3a9e1d605f65354a2ad85c0bf8e836272f62a49b9e80766e1cd7d3c2'
  ])
  await verifyLab(dir,file,fresh())
  await assert.rejects(verifyLab(dir,{...file,lab:'access-v1'},fresh()),/停止/)
  assert.equal(await removeLab(dir, file),true)
})

test('实读演练与旧版回归共用同一生成器，固定历史样本字节与顺序', async t => {
  const dir = await temp(t)
  assert.equal(digest(fixtureDump()), '486ade84496d5a3764bf5197ba97d2bc07a50b1729142594d8c278165de5dd0c')
  assert.equal(digest(faultAccessFixture()), '4d1eb28303eaecd7080eaa86be894903e312a8ed5f7ac2caf1cf2eb9bd3a414c')
  const file = await createLab(dir, fresh())
  assert.equal(file.replay, undefined)
  assert.equal(file.lab, 'access-v1')
  assert.equal(summary(file).lab, file.lab)
  assert.match(summary(file).summary, /实读演练.*合成转储/)
  assert.deepEqual(file.samples.map(s => s.file.lab), ['image', 'null'])
  assert.deepEqual(file.samples.map(s => s.file.sha256), hashes)
  for (const s of file.samples) {
    assert.equal(dirname(s.file.path), join(dir, 'lab-samples', file.id))
    assert.equal(digest(await readFile(s.file.path)), s.file.sha256)
    assert.equal(s.open, undefined)
  }
  assert.throws(() => addSample(newCase('普通'), file.samples[0]!.file), /演练/)
  assert.throws(() => addSample(file, { ...file.samples[0]!.file, lab: undefined }), /演练/)
  await assert.rejects(verifyLab(dir, { ...file, samples: [...file.samples].reverse() }, fresh()), /停止/)
  await assert.rejects(verifyLab(dir, { ...file, replay: 'partial' }, fresh()), /停止/)
  file.samples[0]!.roots = [dir]
  await assert.rejects(verifyLab(dir, file, fresh()), /停止/)
  file.samples[0]!.roots = []
  await verifyLab(dir, file, fresh())
  assert.equal(await removeLab(dir, file), true)
  assert.deepEqual(await readdir(join(dir, 'lab-samples')), [])
})

test('实读演练移除时跳过替换、硬链接、变更内容与额外文件，删除另一份完整样本', async t => {
  const dir = await temp(t)
  for (const mode of ['changed', 'same-bytes', 'linked', 'other-path']) {
    const file = await createLab(dir, fresh())
    const a = file.samples[0]!.file, b = file.samples[1]!.file
    const original = a.path
    const extra = join(dirname(original), 'keep.txt')
    await writeFile(extra, mode)
    if (mode === 'changed') await writeFile(a.path, faultAccessFixture('null'))
    if (mode === 'same-bytes') {
      await rename(a.path, a.path + '.old')
      await writeFile(a.path, faultAccessFixture('image'))
    }
    if (mode === 'linked') await link(a.path, a.path + '.copy')
    if (mode === 'other-path') a.path = extra
    await assert.rejects(verifyLab(dir, file, fresh()), /停止/)
    assert.equal(await removeLab(dir, file), false)
    assert.equal(existsSync(original), true)
    assert.equal(existsSync(b.path), false)
    assert.equal(await readFile(extra, 'utf8'), mode)
  }
})

test('实读演练只接受受控题号，缺引擎或缺安全存储时不创建、不开回放', async t => {
  const dir = await temp(t)
  const w = new Workspace(dir, new Vault<CaseFile, IndexRow>(':memory:'), new ModelGateway({ directory: dir }), host, () => {})
  const temporary = new Workspace(dir, new Vault<CaseFile, IndexRow>(':memory:'), new ModelGateway({ directory: dir }),
    host, () => {}, { exe: '', dia: false })
  try {
    assert.equal((await w.request({ op: 'labSample', path: 'not-allowed' })).ok, false)
    assert.equal((await w.request({ op: 'labSample', scenario: '../unlisted' })).ok, false)
    assert.match((await w.request({ op: 'labSample' })).detail!, /DbgEng/)
    assert.match((await temporary.request({ op: 'labSample' })).detail!, /安全存储/)
    assert.equal(w.snapshot().file, null)
    assert.equal(temporary.snapshot().file, null)
    assert.deepEqual(await readdir(dir), [])
  } finally {
    w.close()
    temporary.close()
  }
})

test('三份实读材料只有 A 随题目变动，篡改题号或换入另一份对照拒绝核验', async t=>{
  const dir=await temp(t)
  const rows=[]
  for(const scenario of ['peer-1-v1','peer-2-v1','peer-3-v1'] as const){
    const file=await createLab(dir,fresh(),scenario)
    assert.equal(file.samples.length,3)
    assert.equal(summary(file).lab,scenario)
    await verifyLab(dir,file,fresh())
    const [a,b,c]=file.samples.map(s=>s.file.sha256)
    rows.push({a,b,c})
    await assert.rejects(verifyLab(dir,{...file,lab:scenario==='peer-1-v1'?'peer-2-v1':'peer-1-v1'},fresh()),/停止/)
    const swapped=structuredClone(file)
    swapped.samples[1]!.file=swapped.samples[2]!.file
    await assert.rejects(verifyLab(dir,swapped,fresh()),/停止/)
    assert.equal(await removeLab(dir,file),true)
  }
  assert.equal(new Set(rows.map(r=>r.a)).size,3)
  for(const s of ['b','c'] as const)assert.equal(new Set(rows.map(r=>r[s])).size,1)
  assert.deepEqual(await readdir(join(dir,'lab-samples')),[])
})

test('启动被拒绝时保留失败证据，历史样本被替换后不再调查，移除时保留替换件', async t => {
  const dir = await temp(t)
  const keyring = { seal: (s: string) => Buffer.from(s), open: (b: Uint8Array) => Buffer.from(b).toString() }
  let checks = 0
  const w = new Workspace(dir, new Vault<CaseFile, IndexRow>(join(dir, 'cases.sqlite'), keyring),
    new ModelGateway({ directory: dir }),
    { ...host, verify: async () => { checks++; throw new Error('本机组件未能核验') } },
    () => {}, { exe: '', dia: false })
  try {
    const pending = w.request({ op: 'labSample' })
    await w.request({ op: 'cancel' })
    await pending
    assert.equal(w.snapshot().file, null)
    assert.equal(checks, 0)
    const failed = await w.request({ op: 'labSample' })
    assert.equal(failed.ok, false)
    assert.match(failed.detail!, /本机组件未能核验/)
    const file = w.snapshot().file!
    assert.equal(checks, 2)
    assert.ok(file.samples.every(s => !s.open && s.status === 'failed'))
    assert.equal(file.evidence.some(e => e.source === 'replay'), false)
    assert.equal(file.evidence.filter(e => e.source === 'dbgeng' && e.coverage === 'failed').length, 2)
    assert.ok((await w.request({ op: 'home' })).ok)
    const [a, b] = file.samples.map(s => s.file.path) as [string, string]
    await writeFile(a, fixtureDump())
    assert.ok((await w.request({ op: 'open', id: file.id })).ok)
    const refused = await w.request({ op: 'retry', sample: 'B' })
    assert.equal(refused.ok, false)
    assert.match(refused.detail!, /已停止读取/)
    assert.equal(checks, 2)
    const removed = await w.request({ op: 'remove', id: file.id })
    assert.ok(removed.ok)
    assert.match(removed.detail!, /保留/)
    assert.deepEqual(await readFile(a), fixtureDump())
    assert.equal(existsSync(b), false)
    assert.equal(w.snapshot().history.length, 0)
  } finally {
    w.close()
  }
})
