import { readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  AssessmentSchema, SessionSummarySchema, type AnalysisEvent, type AnalysisState, type DumpMetadata,
  type ReportV1, type SessionIndex, type SessionSummary
} from '../shared/contracts'
import { assertTransition } from './state-machine'
import { ensureDirectory, nowIso, readJsonFile, writeJsonAtomic } from './utils'

export const SESSION_ID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i

function indexOf(session: SessionSummary): SessionIndex {
  return {
    id: session.id, updatedAt: session.updatedAt, state: session.state,
    fileName: session.dump.fileName, stopCode: session.report?.bugcheck.code
  }
}

export class SessionStore {
  private readonly index = new Map<string, SessionIndex>()
  private readonly pending = new Map<string, Promise<void>>()
  constructor(private readonly root: string) {}

  async initialize(): Promise<void> {
    await ensureDirectory(this.root)
    for (const entry of await readdir(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !SESSION_ID.test(entry.name)) continue
      const session = await this.get(entry.name).catch(() => null)
      if (!session) continue
      // 进程退出后，旧的运行中状态不能继续占用任务，也不能自动恢复云请求。
      if (['idle', 'local_scanning', 'cloud_analyzing', 'verifying'].includes(session.state)) {
        session.state = session.report ? (session.report.source === 'kimi' ? 'completed_ai' : 'completed_local') : 'failed'
        if (session.report?.aiOutcome === 'pending') session.report.aiOutcome = 'interrupted'
        session.error = '上次分析意外中断，未自动重试'
        await this.write(session)
      } else this.index.set(session.id, indexOf(session))
    }
  }

  private sessionPath(id: string): string {
    if (!SESSION_ID.test(id)) throw new Error('无效的会话标识')
    return join(this.root, id, 'session.json')
  }

  // 按会话串行化读改写，取消和后台事件不会相互覆盖。
  private queue<T>(id: string, action: () => Promise<T>): Promise<T> {
    const run = (this.pending.get(id) ?? Promise.resolve()).then(action)
    const tail = run.then(() => undefined, () => undefined)
    this.pending.set(id, tail)
    void tail.then(() => { if (this.pending.get(id) === tail) this.pending.delete(id) })
    return run
  }

  async create(id: string, dump: DumpMetadata): Promise<SessionSummary> {
    const timestamp = nowIso()
    return this.queue(id, () => this.write({
      id, createdAt: timestamp, updatedAt: timestamp, state: 'idle',
      dump, events: [], evidence: [], hypotheses: []
    }))
  }

  private async write(session: SessionSummary): Promise<SessionSummary> {
    const validated = SessionSummarySchema.parse({ ...session, updatedAt: nowIso() })
    await writeJsonAtomic(this.sessionPath(validated.id), validated)
    this.index.set(session.id, indexOf(validated))
    return validated
  }

  // Windows 上正在读取的 session.json 可能无法被原子替换。
  // 同一编号的读取、写入和删除共用队列。队列内部直接读取，不能再次排队等待自己。
  get(id: string): Promise<SessionSummary | null> {
    return this.queue(id, () => this.readStored(id))
  }

  private async readStored(id: string): Promise<SessionSummary | null> {
    const value = await readJsonFile<unknown | null>(this.sessionPath(id), null)
    if (!value) return null
    const session = SessionSummarySchema.parse(value)
    if (session.id !== id) throw new Error('会话标识不一致')
    return session
  }

  list(): SessionIndex[] {
    return [...this.index.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  private update(id: string, mutate: (session: SessionSummary) => void) {
    return this.queue(id, async () => {
      const current = await this.readStored(id)
      if (!current) throw new Error('分析会话不存在')
      if (current.state === 'cancelled') throw new Error('任务已取消')
      mutate(current)
      return this.write(current)
    })
  }

  transition(id: string, state: AnalysisState, event: AnalysisEvent, report?: ReportV1) {
    return this.update(id, session => {
      assertTransition(session.state, state)
      session.state = state
      session.error = state === 'failed' ? event.message : undefined
      session.events.push(event)
      if (report) {
        if (report.source === 'kimi' && session.report?.source === 'local') {
          session.localAssessment = AssessmentSchema.parse(session.report)
        }
        session.report = report
        session.hypotheses = report.hypotheses
        session.evidence = report.evidence
        session.dump = report.dump
      }
    })
  }

  appendEvent(id: string, event: AnalysisEvent) {
    return this.update(id, session => { session.events.push(event) })
  }

  delete(id: string): Promise<void> {
    this.sessionPath(id)
    return this.queue(id, async () => {
      await rm(join(this.root, id), { recursive: true, force: true })
      this.index.delete(id)
    })
  }
}
