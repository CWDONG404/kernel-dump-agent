import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

export interface Keyring {
  seal(value: string): Uint8Array
  open(value: Uint8Array): string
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
  constructor(file: string, private readonly keyring?: Keyring) {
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
  private key(id: string, wrapped: Uint8Array) {
    let value = this.keys.get(id)
    if (!value) {
      if (!this.keyring) throw new Error('当前仅能使用临时案件')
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
    const key = randomBytes(32)
    const wrapped = this.temporary ? Buffer.alloc(0) : this.keyring!.seal(key.toString('base64'))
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
