import { z } from 'zod'
import type {
  ModelMode, ModelProfile, ModelProtocol, ModelReceipt, ModelUsage
} from '../../../shared/v2/model'
import { ModelGatewayError } from './error'

export interface ModelTool {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export interface ModelRequest {
  system: string
  user: string
  tools?: ModelTool[]
  responseSchema?: { name: string; schema: Record<string, unknown> }
  maxOutputTokens?: number
}

export interface ModelToolCall {
  name: string
  arguments: Record<string, unknown>
}

export interface ModelReply {
  text: string
  toolCalls: ModelToolCall[]
  usage: ModelUsage
  receipt: ModelReceipt
}

export interface WireRequest {
  protocol: ModelProtocol
  mode: ModelMode
  body: string
  names: string[]
}

const name = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)
const schema = z.record(z.string(), z.unknown()).refine(value => value.type === 'object')
const requestSchema = z.strictObject({
  system: z.string().min(1).max(65_536),
  user: z.string().min(1).max(400_000),
  tools: z.array(z.strictObject({
    name, description: z.string().min(1).max(4096), parameters: schema
  })).min(1).max(64).optional(),
  responseSchema: z.strictObject({ name, schema }).optional(),
  maxOutputTokens: z.int().min(1).max(65_536).optional()
})

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function checkJson(value: unknown) {
  let count = 0
  let characters = 0
  function visit(item: unknown, depth: number) {
    if (++count > 20_000 || depth > 32 || characters > 512 * 1024) throw new Error()
    if (typeof item === 'string') characters += item.length
    else if (Array.isArray(item)) {
      for (const child of item) visit(child, depth + 1)
    } else if (isObject(item)) {
      const proto = Object.getPrototypeOf(item)
      if (proto !== Object.prototype && proto !== null) throw new Error()
      for (const [key, child] of Object.entries(item)) {
        if (['__proto__', 'prototype', 'constructor', 'toJSON'].includes(key)) throw new Error()
        characters += key.length
        visit(child, depth + 1)
      }
    } else if (item !== null && typeof item !== 'boolean' && !Number.isFinite(item)) throw new Error()
  }
  visit(value, 0)
}

export function encode(
  profile: ModelProfile,
  protocol: ModelProtocol,
  mode: ModelMode,
  input: ModelRequest
): WireRequest {
  try {
    const request = requestSchema.parse(input)
    const { tools, responseSchema, maxOutputTokens: limit } = request
    if (tools && responseSchema) throw new Error()
    if ((mode === 'tools') !== !!tools || (['structured', 'prompt'].includes(mode) && !responseSchema)) {
      throw new Error()
    }
    const names = tools?.map(tool => tool.name) ?? []
    if (new Set(names).size !== names.length) throw new Error()
    if (tools) checkJson(tools)
    if (responseSchema) checkJson(responseSchema)

    let system = request.system
    if (responseSchema && mode !== 'structured') {
      system += '\n仅返回一个符合下列 JSON Schema 的 JSON 对象，不要附加解释或 Markdown。\n'
        + JSON.stringify(responseSchema.schema)
    }
    const native = protocol === 'ollama'
    if (native && profile.provider !== 'ollama') throw new Error()
    const chat = protocol === 'chat' || native
    const body: Record<string, unknown> = { model: profile.model }
    if (chat) {
      body.messages = [{ role: 'system', content: system }, { role: 'user', content: request.user }]
      if (profile.provider === 'openai') body.store = false
      if (native) {
        // 单次请求的上下文和生成上限，不修改服务全局设置。拒绝静默删除前文。
        body.stream = false
        body.think = false
        body.truncate = false
        body.shift = false
        body.options = { num_ctx: 12288, temperature: 0, num_predict: limit ?? 1000 }
      } else if (limit) body[profile.provider === 'openai' ? 'max_completion_tokens' : 'max_tokens'] = limit
    } else {
      body.instructions = system
      body.input = request.user
      body.store = false
      if (limit) body.max_output_tokens = limit
    }
    if (tools) {
      body.tools = tools.map(tool => chat
        ? { type: 'function', function: tool }
        : { type: 'function', ...tool, strict: false })
    }
    if (mode === 'structured' || mode === 'json') {
      const options = { ...responseSchema, strict: true }
      if (native) body.format = mode === 'structured' ? responseSchema!.schema : 'json'
      else if (chat) body.response_format = mode === 'structured'
        ? { type: 'json_schema', json_schema: options }
        : { type: 'json_object' }
      else body.text = { format: mode === 'structured'
        ? { type: 'json_schema', ...options }
        : { type: 'json_object' } }
    }
    const json = JSON.stringify(body)
    if (Buffer.byteLength(json) > 512 * 1024) throw new Error()
    return { protocol, mode, body: json, names }
  } catch {
    throw new ModelGatewayError('invalid_request')
  }
}

export function usageOf(data: unknown, protocol: ModelProtocol): ModelUsage {
  const usage = isObject(data) && isObject(data.usage) ? data.usage : {}
  const count = (value: unknown) => typeof value === 'number' && value >= 0 && Number.isSafeInteger(value) ? value : null
  const native = protocol === 'ollama' && isObject(data)
  const inputTokens = count(native ? data.prompt_eval_count : protocol === 'chat' ? usage.prompt_tokens : usage.input_tokens)
  const outputTokens = count(native ? data.eval_count : protocol === 'chat' ? usage.completion_tokens : usage.output_tokens)
  const totalTokens = count(native ? null : usage.total_tokens)
    ?? (inputTokens !== null && outputTokens !== null ? count(inputTokens + outputTokens) : null)
  return { inputTokens, outputTokens, totalTokens }
}

export function decode(data: unknown, wire: WireRequest): Pick<ModelReply, 'text' | 'toolCalls'> {
  const toolCalls: ModelToolCall[] = []
  const pieces: string[] = []
  function pushCall(tool: unknown) {
    if (!isObject(tool) || typeof tool.name !== 'string' || !wire.names.includes(tool.name)
      || toolCalls.length >= 64) throw new Error()
    const args: unknown = typeof tool.arguments === 'string' ? JSON.parse(tool.arguments) : tool.arguments
    if (!isObject(args)) throw new Error()
    checkJson(args)
    toolCalls.push({ name: tool.name, arguments: args })
  }
  try {
    if (!isObject(data) || data.error) throw new Error()
    if (wire.protocol === 'ollama') {
      if (data.done !== true || data.done_reason === 'length') throw new ModelGatewayError('incomplete')
      if (data.done_reason !== 'stop' || !isObject(data.message) || data.message.role !== 'assistant') throw new Error()
      const msg = data.message
      if (typeof msg.content === 'string') pieces.push(msg.content)
      if (msg.tool_calls != null) {
        if (!Array.isArray(msg.tool_calls)) throw new Error()
        for (const call of msg.tool_calls) {
          if (!isObject(call) || (call.type !== undefined && call.type !== 'function')) throw new Error()
          pushCall(call.function)
        }
      }
    } else if (wire.protocol === 'chat') {
      if (!Array.isArray(data.choices) || data.choices.length !== 1) throw new Error()
      const choice: unknown = data.choices[0]
      if (!isObject(choice)) throw new Error()
      if (choice.finish_reason === 'length') throw new ModelGatewayError('incomplete')
      if (choice.finish_reason === 'content_filter') throw new ModelGatewayError('refused')
      if (choice.finish_reason !== 'stop' && choice.finish_reason !== 'tool_calls') throw new Error()
      const msg = choice.message
      if (!isObject(msg) || (msg.role !== undefined && msg.role !== 'assistant')) throw new Error()
      if (msg.refusal) throw new ModelGatewayError('refused')
      if (typeof msg.content === 'string') pieces.push(msg.content)
      if (msg.tool_calls != null) {
        if (!Array.isArray(msg.tool_calls)) throw new Error()
        for (const call of msg.tool_calls) {
          if (!isObject(call) || call.type !== 'function') throw new Error()
          pushCall(call.function)
        }
      }
      if (choice.finish_reason === 'tool_calls' && !toolCalls.length) throw new Error()
    } else {
      if (data.status === 'incomplete' || data.incomplete_details) throw new ModelGatewayError('incomplete')
      if (data.status !== 'completed' || !Array.isArray(data.output)) throw new Error()
      for (const part of data.output) {
        if (!isObject(part)) throw new Error()
        if (part.type === 'reasoning') continue
        if (part.status != null && part.status !== 'completed') throw new ModelGatewayError('incomplete')
        if (part.type === 'function_call') pushCall(part)
        else if (part.type === 'message' && part.role === 'assistant' && Array.isArray(part.content)) {
          for (const item of part.content) {
            if (!isObject(item)) throw new Error()
            if (item.type === 'refusal') throw new ModelGatewayError('refused')
            if (item.type !== 'output_text' || typeof item.text !== 'string') throw new Error()
            pieces.push(item.text)
          }
        } else throw new Error()
      }
    }
    const text = pieces.join('\n')
    if (wire.mode === 'tools' ? !toolCalls.length : !text.trim()) throw new Error()
    if (wire.mode !== 'tools' && wire.mode !== 'text') {
      const obj: unknown = JSON.parse(text)
      if (!isObject(obj)) throw new Error()
      checkJson(obj)
    }
    return { text, toolCalls }
  } catch (error) {
    if (error instanceof ModelGatewayError) throw error
    throw new ModelGatewayError('invalid_response')
  }
}
