import { randomUUID } from 'node:crypto'
import type { ModelCapabilities, ModelProbe, ModelProtocol } from '../../../shared/v2/model'
import { ModelGatewayError } from './error'
import { encode, type ModelRequest } from './protocol'
import type { Snapshot } from './settings'
import { previewOf, transmit } from './transport'

const system = 'Synthetic connection check. Answer only as requested. No additional text.'
const prompts: Record<ModelProbe['purpose'], string> = {
  connection: 'Reply with OK.',
  tools: 'Call confirm_connection exactly once. Use the only value allowed by its schema.',
  structured: 'Return only the JSON object required by the response schema.',
  json: 'Return only the following JSON object: '
}

function protocolOptions(snapshot: Snapshot): ModelProtocol[] {
  const { provider, protocol } = snapshot.settings
  if (protocol !== 'auto') return [protocol]
  return provider === 'openai' ? ['responses', 'chat'] : ['chat', 'responses']
}

/** 用户主动发起。只发送合成数据，协议回退仅限同一 Base URL。 */
export async function probeCapabilities(
  fetchImpl: typeof fetch, snapshot: Snapshot, signal: AbortSignal
): Promise<ModelCapabilities> {
  const probes: ModelProbe[] = []
  const options = protocolOptions(snapshot)
  async function test(protocol: ModelProtocol, purpose: ModelProbe['purpose']): Promise<boolean> {
    const token = randomUUID()
    const schema = {
      type: 'object', additionalProperties: false, required: ['check'],
      properties: { check: { type: 'string', enum: [token] } }
    }
    const input: ModelRequest = { system, user: prompts[purpose], maxOutputTokens: 1024 }
    if (purpose === 'tools') {
      input.tools = [{ name: 'confirm_connection', description: 'Confirm connectivity.', parameters: schema }]
    }
    if (purpose === 'structured') input.responseSchema = { name: 'connectivity', schema }
    if (purpose === 'json') input.user += JSON.stringify({ check: token })
    const wire = encode(snapshot.settings, protocol, purpose === 'connection' ? 'text' : purpose, input)
    const preview = previewOf(snapshot.settings, wire)
    try {
      const reply = await transmit(fetchImpl, snapshot, preview, wire, signal)
      let supported = true
      if (purpose !== 'connection') {
        const object = purpose === 'tools'
          ? (reply.toolCalls.length === 1 ? reply.toolCalls[0]?.arguments : undefined)
          : JSON.parse(reply.text)
        supported = !!object && Object.keys(object).length === 1 && object.check === token
      }
      probes.push({ purpose, protocol, supported, usage: reply.usage, httpStatus: reply.receipt.httpStatus })
      return supported
    } catch (error) {
      if (!(error instanceof ModelGatewayError) || !error.receipt) throw error
      const { httpStatus, usage } = error.receipt
      const rejected = error.code === 'http' && [400, 404, 405, 415, 422, 501].includes(httpStatus ?? 0)
      const mayTryAnother = purpose === 'connection'
        ? protocol === options[0] && options.length > 1 && rejected && [404, 405, 501].includes(httpStatus ?? 0)
        : rejected || ['invalid_response', 'refused', 'incomplete'].includes(error.code)
      if (!mayTryAnother) throw error
      probes.push({ purpose, protocol, supported: false, usage, httpStatus })
      return false
    }
  }
  for (const protocol of options) {
    if (!await test(protocol, 'connection')) continue
    const tools = await test(protocol, 'tools')
    const structured = await test(protocol, 'structured')
    const jsonMode = !structured && await test(protocol, 'json')
    return { protocol, tools, structured, jsonMode, probes, testedAt: new Date().toISOString() }
  }
  throw new ModelGatewayError('unsupported')
}
