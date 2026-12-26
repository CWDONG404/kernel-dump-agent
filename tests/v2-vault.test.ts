import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { CHUNK, Vault, receipt } from '../src/main/v2/vault'
import { hashFile, inspect, verifyStamp, filePath } from '../src/main/v2/files'

async function scratch() {
  await mkdir('.tmp', { recursive: true })
  return mkdtemp(join('.tmp', 'vault-'))
}
const ring = { seal: (s: string) => Buffer.from(s), open: (b: Uint8Array) => Buffer.from(b).toString() }
const seed = { id: 'case1', created: 'yesterday', updated: 'today', title: '仅在本机的私有案件标识' }
const other = { ...seed, id: 'case2' }
const long = '观察到 ' + randomUUID() + ' 线索\n' + '设备等待'.repeat(CHUNK) + '\n末尾仍可追到'
const r = receipt(long)
test('提交多块证据与索引，重开可以验证，案名和 UTF-8 正文不落明文', async () => {
  const folder = await scratch()
  try {
    const file = join(folder, 'cases.sqlite')
    const a = new Vault(file, ring)
    a.create(seed, seed.title)
    a.create(other, '另案')
    a.save(seed, seed.title, new Map([['E1', long]]))
    assert.equal(a.raw(seed.id, 'E1', r), long)
    assert.throws(() => a.raw(other.id, 'E1', r))
    for (const path of await readdir(folder)) {
      const bytes = await readFile(join(folder, path))
      assert.equal(bytes.includes(seed.title), false)
      assert.equal(bytes.includes('设备等待'), false)
    }
    a.close()
    const b = new Vault<typeof seed,string>(file, ring)
    assert.deepEqual(b.load(seed.id), seed)
    assert.equal(b.raw(seed.id, 'E1', r), long)
    assert.throws(() => b.raw(seed.id, 'E1', { ...r, bytes: r.bytes + 1 }))
    assert.throws(() => b.save({ ...seed, title: '冲突' }, '冲突', new Map([['E2','新证据'],['E1','覆盖']])))
    assert.equal(b.load(seed.id).title, seed.title)
    assert.throws(() => b.raw(seed.id, 'E2', receipt('新证据')))
    const adversary = new DatabaseSync(file)
    adversary.exec("UPDATE blocks SET payload=zeroblob(54) WHERE owner='case1' AND seq=1")
    adversary.close()
    assert.throws(() => b.raw(seed.id, 'E1', r))
    b.remove(seed.id)
    assert.deepEqual(b.list().items,['另案'])
    assert.deepEqual(b.load(other.id),other)
    b.close()
    const locked = new Vault(file, { ...ring, open: () => { throw new Error('locked') } })
    assert.equal(locked.list().locked, 1)
    locked.close()
  } finally { await rm(folder, { recursive: true, force: true }) }
})
test('无系统保护时退回内存，不能落盘', async () => {
  const folder = await scratch()
  try {
    const a = new Vault(join(folder, 'memory.sqlite'))
    assert.equal(a.temporary, true)
    a.create(seed, seed.title)
    a.save(seed, seed.title, new Map([['E1',long]]))
    assert.equal(a.raw(seed.id,'E1',r),long)
    a.close()
    assert.deepEqual(await readdir(folder),[])
  } finally { await rm(folder, { recursive:true, force:true }) }
})
test('相同头尾而中段不同的文件不能被当成重复，拒绝移花接木和取消后完成', async () => {
  const folder = await scratch()
  try {
    const input = Buffer.alloc(257*1024)
    input.write('PAGEDU64')
    input.writeUInt32LE(0x8664,0x30)
    const path = join(process.cwd(),folder,'副本.dmp')
    await writeFile(path,input)
    const signal = new AbortController().signal
    const f = await inspect(path)
    const fingerprint = await hashFile(f,signal)
    assert.deepEqual(await readFile(path),input)
    input[120*1024] = 3
    await writeFile(path,input)
    const second = await inspect(path)
    assert.notEqual(fingerprint,await hashFile(second,signal))
    await assert.rejects(hashFile({...second,sha256:fingerprint},signal))
    await assert.rejects(hashFile(second,AbortSignal.abort()))
    await writeFile(path,'PAGEDU64')
    await assert.rejects(verifyStamp(second))
    await assert.rejects(inspect(path))
    assert.throws(()=>filePath(path+';srv*',true))
  } finally { await rm(folder, { recursive:true, force:true }) }
})
