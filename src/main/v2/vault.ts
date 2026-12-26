import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

export interface Keyring {
  seal(value: string): Uint8Array
  open(value: Uint8Array): string
}

export interface AsyncKeyring {
  isAsyncEncryptionAvailable(): Promise<boolean>
  encryptStringAsync(value: string): Promise<Buffer>
  decryptStringAsync(value: Buffer): Promise<{
    result: string
    shouldReEncrypt?: boolean
    isTemporarilyUnavailable?: boolean
  }>
}

export interface StoredDocument { id: string; created: string; updated: string }
export interface ChunkReceipt { bytes: number; digest: string }

export const CHUNK = 128 * 1024
const MAX_EVIDENCE = 16 * 1024 * 1024
const digest = (buf: Buffer) => createHash('sha256').update(buf).digest('hex')

// 密钥由主进程交给操作系统保护。SQLite、WAL 与临时页都只接触密文。
// 数据库主键、序号、时间与大小属于明文运行元数据。
function protect(key: Buffer, scope: string, plain: Buffer): Buffer {
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(Buffer.from(scope))
  return Buffer.concat([nonce, cipher.update(plain), cipher.final(), cipher.getAuthTag()])
}
function read(key: Buffer, scope: string, value: Uint8Array): Buffer {
  const cipher = createDecipheriv('aes-256-gcm', key, value.subarray(0, 12))
  cipher.setAAD(Buffer.from(scope))
  cipher.setAuthTag(value.subarray(-16))
  return Buffer.concat([cipher.update(value.subarray(12, -16)), cipher.final()])
}
function blob(value: unknown): Uint8Array {
  if (!(value instanceof Uint8Array)) throw new Error('案件数据不完整')
  return value
}
export class Vault<T extends StoredDocument, S> {
  private readonly db: DatabaseSync
  private readonly keys = new Map<string, Buffer>()
  readonly temporary: boolean
  constructor(file: string, private readonly keyring?: Keyring | AsyncKeyring) {
    this.temporary = !keyring || file === ':memory:'
    if (!this.temporary) mkdirSync(dirname(file), { recursive: true })
    this.db = new DatabaseSync(this.temporary ? ':memory:' : file, { allowExtension: false })
    this.db.exec(`
      PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF;
      PRAGMA temp_store=MEMORY; PRAGMA secure_delete=ON;
      PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS cases (
        id TEXT PRIMARY KEY, created TEXT NOT NULL, updated TEXT NOT NULL,
        wrapped BLOB NOT NULL, title BLOB NOT NULL, head BLOB NOT NULL
      );
      CREATE TABLE IF NOT EXISTS blocks (
        owner TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
        ref TEXT NOT NULL, seq INTEGER NOT NULL, payload BLOB NOT NULL,
        PRIMARY KEY(owner,ref,seq)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS recent ON cases(updated DESC);
    `)
  }
  // 加载列表时本就要解开每个案件标题。先异步取得各案件密钥，后续证据事务保持同步原子性。
  // 没有可用的系统保护时不打开磁盘数据库，也不回退到明文。
  static async connect<D extends StoredDocument, I>(file: string, storage: AsyncKeyring) {
    const available = await storage.isAsyncEncryptionAvailable().catch(() => false)
    const vault = new Vault<D, I>(file, available ? storage : undefined)
    if (vault.temporary) return vault
    try {
      await vault.unlock(storage)
      return vault
    } catch (error) {
      vault.close()
      throw error
    }
  }

  private async unlock(storage: AsyncKeyring) {
    const items = this.db.prepare('SELECT id, wrapped, title FROM cases ORDER BY updated DESC').all()
    const rotate = this.db.prepare('UPDATE cases SET wrapped=? WHERE id=? AND wrapped=?')
    for (const row of items) {
      const id = String(row.id)
      let candidate: Buffer | undefined
      try {
        const previous = Buffer.from(blob(row.wrapped))
        const opened = await storage.decryptStringAsync(previous)
        if (opened.isTemporarilyUnavailable || !/^[A-Za-z0-9+/]{43}=$/.test(opened.result)) continue
        candidate = Buffer.from(opened.result, 'base64')
        // 先用原来的案件标识验证标题和认证标签，再考虑迁移。任何失败都不更改旧包裹。
        if (candidate.length !== 32 || candidate.toString('base64') !== opened.result) continue
        read(candidate, id + '/list', blob(row.title)).fill(0)
        this.keys.set(id, candidate)
        candidate = undefined
        if (opened.shouldReEncrypt) {
          const next = await storage.encryptStringAsync(opened.result)
          if (!next.length) continue
          const checked = await storage.decryptStringAsync(next)
          if (!checked.isTemporarilyUnavailable && checked.result === opened.result) rotate.run(next, id, previous)
        }
      } catch {
        // 不可用、密钥改变或标题损坏只锁定这一条，由 list 展示锁定数量。重包裹失败不影响已验证的读取。
      } finally {
        candidate?.fill(0)
      }
    }
  }
  private key(id: string, wrapped: Uint8Array) {
    let value = this.keys.get(id)
    if (!value) {
      if (!this.keyring || !('open' in this.keyring)) throw new Error('无法解锁案件')
      value = Buffer.from(this.keyring.open(wrapped), 'base64')
      if (value.length !== 32) throw new Error('无法解锁案件')
      this.keys.set(id, value)
    }
    return value
  }
  private lookup(id: string) {
    const row = this.db.prepare('SELECT wrapped FROM cases WHERE id=?').get(id)
    if (!row) throw new Error('找不到案件')
    return this.key(id, blob(row.wrapped))
  }
  private transact(run: () => void) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      run()
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }
  create(doc: T, summary: S) {
    if (this.keyring && !('seal' in this.keyring)) throw new Error('系统保护需要异步创建案件')
    const key = randomBytes(32)
    try {
      const wrapped = this.temporary ? Buffer.alloc(0) : this.keyring!.seal(key.toString('base64'))
      this.insert(doc, summary, key, wrapped)
    } catch (e) {
      key.fill(0)
      throw e
    }
  }
  async createProtected(doc: T, summary: S, signal?: AbortSignal) {
    signal?.throwIfAborted()
    if (!this.keyring || 'seal' in this.keyring) return this.create(doc, summary)
    const key = randomBytes(32)
    try {
      const wrapped = await this.keyring.encryptStringAsync(key.toString('base64'))
      signal?.throwIfAborted()
      if (!wrapped.length) throw new Error('未能保护案件，请检查系统存储是否可用。')
      this.insert(doc, summary, key, wrapped)
    } catch (e) {
      key.fill(0)
      throw e
    }
  }
  private insert(doc: T, summary: S, key: Buffer, wrapped: Uint8Array) {
    this.db.prepare('INSERT INTO cases VALUES (?,?,?,?,?,?)').run(
      doc.id, doc.created, doc.updated, wrapped,
      protect(key, doc.id + '/list', Buffer.from(JSON.stringify(summary))),
      protect(key, doc.id + '/head', Buffer.from(JSON.stringify(doc)))
    )
    this.keys.set(doc.id, key)
  }
  list(): { items: S[]; locked: number } {
    const items: S[] = []
    let locked = 0
    for (const row of this.db.prepare('SELECT id, wrapped, title FROM cases ORDER BY updated DESC').iterate()) {
      try {
        const id = String(row.id)
        const key = this.key(id, blob(row.wrapped))
        items.push(JSON.parse(read(key, id + '/list', blob(row.title)).toString()))
      } catch {
        // 保留无法解锁的案件。不能把损坏当空数据覆盖回去。
        locked++
      }
    }
    return { items, locked }
  }
  load(id: string): T {
    const row = this.db.prepare('SELECT wrapped,head FROM cases WHERE id=?').get(id)
    if (!row) throw new Error('案件不存在或已被移除')
    const key = this.key(id, blob(row.wrapped))
    const value: T = JSON.parse(read(key, id + '/head', blob(row.head)).toString())
    if (value.id !== id) throw new Error('案件身份校验失败')
    return value
  }
  // 一次提交最新视图、索引及本次所有证据，不出现悬空引用。
  save(doc: T, summary: S, entries: Map<string, string> = new Map()) {
    const key = this.lookup(doc.id)
    const head = protect(key, doc.id + '/head', Buffer.from(JSON.stringify(doc)))
    const title = protect(key, doc.id + '/list', Buffer.from(JSON.stringify(summary)))
    this.transact(() => {
      if (entries.size > 0) {
        const write = this.db.prepare('INSERT INTO blocks VALUES (?,?,?,?)')
        for (const [ref, text] of entries) {
          const raw = Buffer.from(text)
          if (raw.length > MAX_EVIDENCE) throw new Error('单条记录过大，请缩小调查范围')
          for (let offset = 0, seq = 0; offset < Math.max(1, raw.length); offset += CHUNK, seq++) {
            write.run(doc.id, ref, seq, protect(key, `${doc.id}/${ref}/${seq}`, raw.subarray(offset, offset + CHUNK)))
          }
        }
      }
      this.db.prepare('UPDATE cases SET updated=?,title=?,head=? WHERE id=?').run(doc.updated, title, head, doc.id)
    })
  }
  raw(id: string, ref: string, receipt: ChunkReceipt) {
    const key = this.lookup(id)
    const blocks: Buffer[] = []
    for (const row of this.db.prepare('SELECT seq,payload FROM blocks WHERE owner=? AND ref=? ORDER BY seq').iterate(id, ref)) {
      if (row.seq !== blocks.length || blocks.length >= MAX_EVIDENCE / CHUNK) throw new Error('证据分块不完整')
      blocks.push(read(key, `${id}/${ref}/${row.seq}`, blob(row.payload)))
    }
    const data = Buffer.concat(blocks)
    if (!blocks.length || data.length !== receipt.bytes || digest(data) !== receipt.digest) throw new Error('证据完整性核对失败')
    return data.toString('utf8')
  }
  remove(id: string) {
    this.db.prepare('DELETE FROM cases WHERE id=?').run(id)
    this.keys.get(id)?.fill(0)
    this.keys.delete(id)
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  }
  close() {
    for (const key of this.keys.values()) key.fill(0)
    this.keys.clear()
    this.db.close()
  }
}

export function receipt(text: string): ChunkReceipt {
  const data = Buffer.from(text)
  return { bytes: data.length, digest: digest(data) }
}
