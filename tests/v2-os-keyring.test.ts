import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { resolve, join } from 'node:path'
import { Vault, receipt, type AsyncKeyring } from '../src/main/v2/vault'

type Doc = { id: string; created: string; updated: string; text: string }
function testVault(t: TestContext) {
  const tmp = resolve('.tmp')
  mkdirSync(tmp, { recursive: true })
  const base = mkdtempSync(join(tmp, 'vault-keys-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  return join(base, 'synthetic.sqlite')
}
function doc(): Doc {
  return { id: randomUUID(), created: '2024', updated: '2025', text: '只使用本测试生成的资料' }
}
const old = {
  seal: (value: string) => Buffer.from('old:' + value),
  open: (value: Uint8Array) => Buffer.from(value).subarray(4).toString()
}
const wrap: AsyncKeyring = {
  async isAsyncEncryptionAvailable() {
    return true
  },
  async encryptStringAsync(value) {
    return Buffer.from('new:' + value)
  },
  async decryptStringAsync(value) {
    return { result: old.open(value), shouldReEncrypt: value.toString().startsWith('old:') }
  }
}
const data = '合成观测'
function wrapped(path: string, id: string) {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return Buffer.from(db.prepare('SELECT wrapped FROM cases WHERE id=?').get(id)!.wrapped as Uint8Array)
  } finally {
    db.close()
  }
}

test('异步系统保护兼容既有案件和分块证据，确认身份后按需重新包裹', async (t) => {
  const file = testVault(t),
    input = doc(),
    other = doc()
  const original = new Vault<Doc, string>(file, old)
  original.create(input, input.text)
  original.save(input, input.text, new Map([['E1', data]]))
  original.close()
  assert.ok(wrapped(file, input.id).toString().startsWith('old:'))
  const upgraded = await Vault.connect<Doc, string>(file, wrap)
  assert.deepEqual(upgraded.load(input.id), input)
  assert.equal(upgraded.raw(input.id, 'E1', receipt(data)), data)
  await upgraded.createProtected(other, '另一条')
  upgraded.close()
  for (const record of [input, other]) assert.ok(wrapped(file, record.id).toString().startsWith('new:'))
  const next = await Vault.connect<Doc, string>(file, wrap)
  assert.equal(next.list().items.length, 2)
  assert.deepEqual(next.load(input.id), input)
  assert.deepEqual(next.load(other.id), other)
  next.close()
})
test('单案暂时打不开或返回错误材料时原文和旧密钥不变，其余案件仍可读', async (t) => {
  const file = testVault(t),
    a = doc(),
    b = doc()
  const legacy = new Vault<Doc, string>(file, old)
  legacy.create(a, 'a')
  legacy.create(b, 'b')
  legacy.close()
  const before = wrapped(file, a.id)
  for (const fail of ['error', 'invalid', 'temporary']) {
    const conn = await Vault.connect<Doc, string>(file, {
      ...wrap,
      async decryptStringAsync(buf) {
        if (!buf.equals(before)) return wrap.decryptStringAsync(buf)
        if (fail === 'error') throw Error()
        return {
          result: fail === 'invalid' ? Buffer.alloc(32, 1).toString('base64') : old.open(buf),
          shouldReEncrypt: true,
          isTemporarilyUnavailable: fail === 'temporary'
        }
      }
    })
    assert.deepEqual(conn.list(), { items: ['b'], locked: 1 })
    assert.throws(() => conn.load(a.id))
    conn.close()
    assert.ok(wrapped(file, a.id).equals(before))
  }
  const rotation = await Vault.connect<Doc, string>(file, {
    ...wrap,
    async encryptStringAsync() {
      throw Error()
    }
  })
  assert.deepEqual(rotation.load(a.id), a)
  rotation.close()
  assert.ok(wrapped(file, a.id).equals(before))
})
test('加密不可用仅用内存，创建失败和取消不写任何持久案件', async (t) => {
  const file = testVault(t),
    a = doc()
  const ephemeral = await Vault.connect<Doc, string>(file, {
    ...wrap,
    async isAsyncEncryptionAvailable() {
      throw Error()
    }
  })
  assert.ok(ephemeral.temporary)
  await ephemeral.createProtected(a, 'private')
  assert.deepEqual(ephemeral.load(a.id), a)
  ephemeral.close()
  for (const why of ['error', 'abort', 'empty']) {
    const ctrl = new AbortController()
    const conn = await Vault.connect<Doc, string>(file, {
      ...wrap,
      async encryptStringAsync(value) {
        if (why === 'abort') ctrl.abort()
        if (why === 'error') throw Error()
        return why === 'empty' ? Buffer.alloc(0) : wrap.encryptStringAsync(value)
      }
    })
    assert.deepEqual(conn.list(), { items: [], locked: 0 })
    await assert.rejects(conn.createProtected(a, a.text, ctrl.signal))
    assert.deepEqual(conn.list(), { items: [], locked: 0 })
    conn.close()
  }
})
