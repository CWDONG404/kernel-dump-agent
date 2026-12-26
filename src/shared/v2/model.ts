/** 仅传输公开配置和业务正文。apiKey 只能随保存操作单向进入主进程。 */
export const MODEL_PROVIDERS = ['openai', 'deepseek', 'kimi', 'compatible', 'ollama', 'lmstudio'] as const
export type ModelProvider = typeof MODEL_PROVIDERS[number]
export type ModelProtocol = 'chat' | 'responses' | 'ollama'
export type ModelMode = 'text' | 'tools' | 'structured' | 'json' | 'prompt'

export const MODEL_PRESETS: Record<ModelProvider, { label: string; baseUrl: string; model: string }> = {
  openai: { label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5-mini' },
  deepseek: { label: 'DeepSeek', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash' },
  kimi: { label: 'Kimi 开放平台', baseUrl: 'https://api.moonshot.cn/v1', model: 'kimi-k3.1-pro' },
  compatible: { label: '自定义兼容接口', baseUrl: '', model: '' },
  ollama: { label: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3:8b' },
  lmstudio: { label: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1', model: '' }
}

export interface ModelProfile {
  provider: ModelProvider
  baseUrl: string
  model: string
  protocol: ModelProtocol | 'auto'
  timeoutMs: number
}

export interface SaveModelSettings extends ModelProfile {
  keyMode?: 'memory' | 'encrypted' | 'remove'
  apiKey?: string
}

export interface ModelUsage {
  inputTokens: number | null
  outputTokens: number | null
  totalTokens: number | null
}

export interface ModelProbe {
  protocol: ModelProtocol
  purpose: 'connection' | 'tools' | 'structured' | 'json'
  supported: boolean
  usage: ModelUsage
  httpStatus: number | null
}

export interface ModelCapabilities {
  protocol: ModelProtocol
  tools: boolean
  structured: boolean
  jsonMode: boolean
  testedAt: string
  probes: ModelProbe[]
}

export interface ModelSettings extends ModelProfile {
  configId: string
  keyState: 'none' | 'memory' | 'encrypted' | 'locked'
  capabilities: ModelCapabilities | null
}

export interface ModelRequestPreview {
  requestId: string
  configId: string
  provider: ModelProvider
  model: string
  endpoint: string
  protocol: ModelProtocol
  mode: ModelMode
  /** 发送的完整 UTF-8 JSON，不含授权头。 */
  body: string
  bodySha256: string
  bytes: number
}

export interface ModelReceipt extends Omit<ModelRequestPreview, 'body'> {
  startedAt: string
  finishedAt: string
  durationMs: number
  /** 已交给传输层，无法据此判断对端是否收到了请求。 */
  dispatched: boolean
  httpStatus: number | null
  usage: ModelUsage
  outcome: 'success' | 'failure' | 'cancelled' | 'timeout'
  errorCode?: string
}
