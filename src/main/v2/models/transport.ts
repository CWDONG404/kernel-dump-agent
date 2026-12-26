import { createHash, randomUUID } from 'node:crypto'
import type { ModelReceipt, ModelRequestPreview, ModelSettings } from '../../../shared/v2/model'
import { ModelGatewayError, type ModelErrorCode } from './error'
import { decode, usageOf, type ModelReply, type WireRequest } from './protocol'
import type { Snapshot } from './settings'

const MAX_RESPONSE = 1024 * 1024

export function previewOf(settings: ModelSettings, wire: WireRequest): ModelRequestPreview {
  const { provider, configId, baseUrl, model } = settings
  const { mode, protocol, body } = wire
  return {
    requestId: randomUUID(), configId, provider, model, mode, protocol,
    endpoint: baseUrl + (protocol === 'ollama' ? '/api/chat' : protocol === 'chat' ? '/chat/completions' : '/responses'),
    body, bodySha256: createHash('sha256').update(body).digest('hex'), bytes: Buffer.byteLength(body)
  }
}

function statusError(response: Response): ModelErrorCode | null {
  const status = response.status
  if (response.redirected || response.type === 'opaqueredirect' || (status >= 300 && status < 400)) return 'redirect'
  if (status === 401 || status === 403) return 'unauthorized'
  if (status === 429) return 'rate_limit'
  return response.ok ? null : 'http'
}

async function readResponse(response: Response, signal: AbortSignal): Promise<unknown> {
  const error = statusError(response)
  if (error || Number(response.headers.get('content-length')) > MAX_RESPONSE) {
    void response.body?.cancel().catch(() => {})
    throw new ModelGatewayError(error ?? 'too_large')
  }
  if (!response.body) throw new ModelGatewayError('invalid_response')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let bytes = 0
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    while (!signal.aborted) {
      const part = await reader.read()
      if (part.done) break
      bytes += part.value.byteLength
      if (bytes > MAX_RESPONSE) {
        cancel()
        throw new ModelGatewayError('too_large')
      }
      if (part.value.byteLength) chunks.push(part.value)
    }
    if (signal.aborted) throw new ModelGatewayError('cancelled')
    try {
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
    } catch {
      throw new ModelGatewayError('invalid_response')
    }
  } finally {
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
}

/** 仅发送已准备的字节。禁止凭据、服务响应或业务原文流入发送账目和异常。 */
export async function transmit(
  fetchImpl: typeof fetch, snapshot: Snapshot, preview: ModelRequestPreview, wire: WireRequest, signal?: AbortSignal
): Promise<ModelReply> {
  const { body, ...metadata } = preview
  const start = Date.now()
  let usage = usageOf(null, wire.protocol)
  let httpStatus: number | null = null
  let dispatched = false
  const controller = new AbortController()
  const abort = () => controller.abort('cancelled')
  const timer = setTimeout(() => controller.abort('timeout'), snapshot.settings.timeoutMs)
  signal?.addEventListener('abort', abort, { once: true })
  function receipt(errorCode?: ModelErrorCode): ModelReceipt {
    const end = Date.now()
    return {
      ...metadata, startedAt: new Date(start).toISOString(), finishedAt: new Date(end).toISOString(),
      durationMs: Math.max(0, end - start), dispatched, httpStatus, usage,
      outcome: !errorCode ? 'success' :
        (errorCode === 'timeout' || errorCode === 'cancelled') ? errorCode : 'failure',
      ...(errorCode ? { errorCode } : {})
    }
  }
  try {
    if (signal?.aborted) throw new ModelGatewayError('cancelled')
    const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' }
    if (snapshot.key) headers.Authorization = 'Bearer ' + snapshot.key
    const exchange = async () => {
      dispatched = true
      const response = await fetchImpl(preview.endpoint, {
        method: 'POST', headers, body, signal: controller.signal,
        redirect: 'manual', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer'
      })
      if (controller.signal.aborted) {
        void response.body?.cancel().catch(() => {})
        throw new ModelGatewayError('cancelled')
      }
      httpStatus = response.status
      return readResponse(response, controller.signal)
    }
    const deadline = new Promise<never>((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(new ModelGatewayError('cancelled')), { once: true })
    })
    const data = await Promise.race([exchange(), deadline])
    usage = usageOf(data, wire.protocol)
    const reply = decode(data, wire)
    if (snapshot.key && (reply.text.includes(snapshot.key)
      || JSON.stringify(reply.toolCalls).includes(JSON.stringify(snapshot.key).slice(1, -1)))) {
      throw new ModelGatewayError('invalid_response')
    }
    return { ...reply, usage, receipt: receipt() }
  } catch (error) {
    const code = controller.signal.aborted ? controller.signal.reason === 'timeout' ? 'timeout' : 'cancelled'
      : error instanceof ModelGatewayError ? error.code : 'network'
    throw new ModelGatewayError(code, receipt(code))
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
}
