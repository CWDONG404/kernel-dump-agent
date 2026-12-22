import { createHash, randomUUID } from 'node:crypto'
import { CloudPreviewSchema, type AppSettings, type Evidence, type ProviderId } from '../shared/contracts'
import { buildKimiRequest } from './kimi-client'
import { shareableEvidence } from './redaction'

interface ReviewContext {
  sessionId: string
  settings: AppSettings
  key: string | null
}

interface Envelope {
  previewId: string
  sessionId: string
  providerId: ProviderId
  expiresAt: number
  selectedIds: string[]
  binding: string
  body: string
}

function binding({ sessionId, settings, key }: ReviewContext) {
  return createHash('sha256').update(JSON.stringify([sessionId, settings, key])).digest('hex')
}

// 预览保留在主进程内。确认只接受一次性编号，不接受来自页面的正文或二次选择。
export class ReviewConsent {
  private pending?: Envelope

  preview(ctx: ReviewContext, model: string, evidence: Evidence[], ids?: string[]) {
    this.pending = undefined
    const items = shareableEvidence(evidence)
    const { sessionId, settings, key } = ctx
    const providerId = settings.selectedProviderId
    const makeRequest = (list: Evidence[]) => buildKimiRequest(providerId, model, settings, list)
    const limit = 512 * 1024
    const selected: Evidence[] = []
    const previewId = randomUUID()
    const expiresAt = Date.now() + 5 * 60_000
    if (ids) selected.push(...items.filter(item => ids.includes(item.id)))
    else {
      for (const item of items) {
        if (!item.shareByDefault) continue
        if (Buffer.byteLength(JSON.stringify(makeRequest([...selected, item]))) <= limit) selected.push(item)
      }
      if (!selected.length && items.length) {
        return CloudPreviewSchema.parse({
          previewId, expiresAt, sessionId,
          providerId, model, evidence: items, request: {}, canSend: false, selectedIds: [],
          reasoningEffort: settings.reasoningEffort
        })
      }
    }
    if (!selected.length) throw new Error('请选择至少一条可复核的证据')
    if (ids && selected.length !== ids.length) throw new Error('证据已变化，请重新预览')
    const request = makeRequest(selected)
    const body = JSON.stringify(request)
    if (Buffer.byteLength(body) > limit) throw new Error('所选内容超过 512 KiB，请缩小证据范围')
    const selectedIds = selected.map(item => item.id)
    if (key) this.pending = { previewId, expiresAt, sessionId, providerId, selectedIds, binding: binding(ctx), body }
    return CloudPreviewSchema.parse({
      previewId, expiresAt, sessionId, providerId, model, evidence: items, request,
      canSend: Boolean(key), selectedIds, reasoningEffort: settings.reasoningEffort
    })
  }

  consume(ctx: ReviewContext, previewId: string) {
    const approved = this.pending
    if (!approved || approved.previewId !== previewId || approved.sessionId !== ctx.sessionId) {
      throw new Error('请先检查待发送的证据')
    }
    this.clear()
    if (!ctx.key || approved.expiresAt <= Date.now() || approved.binding !== binding(ctx)) {
      throw new Error('预览已过期或设置已更改，请重新确认')
    }
    return { body: approved.body, selectedIds: approved.selectedIds, providerId: approved.providerId, key: ctx.key }
  }

  clear(previewId?: string) {
    if (!previewId || previewId === this.pending?.previewId) this.pending = undefined
  }
}
