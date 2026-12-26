import type {
  ModelCapabilities, ModelRequestPreview, ModelSettings, SaveModelSettings
} from '../../../shared/v2/model'
import { ModelGatewayError } from './error'
import { probeCapabilities } from './probes'
import { encode, type ModelReply, type ModelRequest, type WireRequest } from './protocol'
import { ModelVault, requireCredential, type KeyStorage } from './settings'
import { previewOf, transmit } from './transport'

export { ModelGatewayError, type ModelErrorCode } from './error'
export type { ModelReply, ModelRequest, ModelTool, ModelToolCall } from './protocol'
export type { KeyStorage } from './settings'

export interface ModelGatewayOptions {
  directory: string
  safeStorage?: KeyStorage
  fetch?: typeof fetch
}

export interface PreparedModelRequest {
  readonly preview: Readonly<ModelRequestPreview>
}

interface Tested {
  configId: string
  capabilities: ModelCapabilities
}

export class ModelGateway {
  readonly #vault: ModelVault
  readonly #fetch: typeof fetch
  readonly #prepared = new WeakMap<PreparedModelRequest, { tested: Tested; wire: WireRequest }>()
  #tested?: Tested
  #probe?: { configId: string; controller: AbortController }

  constructor(options: ModelGatewayOptions) {
    this.#vault = new ModelVault(options.directory, options.safeStorage)
    this.#fetch = options.fetch ?? globalThis.fetch
  }

  #public(settings: ModelSettings): ModelSettings {
    const tested = this.#tested
    const capabilities = tested?.configId === settings.configId ? structuredClone(tested.capabilities) : null
    return { ...settings, capabilities }
  }

  async getSettings(): Promise<ModelSettings> {
    return this.#public((await this.#vault.read()).settings)
  }

  async saveSettings(input: SaveModelSettings): Promise<ModelSettings> {
    const settings = await this.#vault.save(input)
    if (settings.configId !== this.#tested?.configId) this.#tested = undefined
    if (this.#probe && settings.configId !== this.#probe.configId) this.#probe.controller.abort()
    return this.#public(settings)
  }

  async testConnection(signal?: AbortSignal): Promise<ModelSettings> {
    const snapshot = await this.#vault.read()
    requireCredential(snapshot)
    if (signal?.aborted) throw new ModelGatewayError('cancelled')
    if (this.#probe) throw new ModelGatewayError('stale')
    const controller = new AbortController()
    this.#probe = { configId: snapshot.settings.configId, controller }
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    this.#tested = undefined
    try {
      const capabilities = await probeCapabilities(this.#fetch, snapshot, combined)
      const current = (await this.#vault.read()).settings
      if (combined.aborted) throw new ModelGatewayError('cancelled')
      if (current.configId !== snapshot.settings.configId) throw new ModelGatewayError('stale')
      this.#tested = { configId: current.configId, capabilities }
      return this.#public(current)
    } finally {
      this.#probe = undefined
    }
  }

  /** 主进程校验案件字段、预算和授权。此步骤只形成预览，不发送。 */
  async prepare(input: ModelRequest): Promise<PreparedModelRequest> {
    const snapshot = await this.#vault.read()
    requireCredential(snapshot)
    const tested = this.#tested
    if (!tested || tested.configId !== snapshot.settings.configId) throw new ModelGatewayError('untested')
    const capabilities = tested.capabilities
    if (input?.tools && !capabilities.tools) throw new ModelGatewayError('unsupported')
    const mode = input?.tools ? 'tools' : !input?.responseSchema ? 'text'
      : capabilities.structured ? 'structured' : capabilities.jsonMode ? 'json' : 'prompt'
    const wire = encode(snapshot.settings, capabilities.protocol, mode, input)
    if (snapshot.key && wire.body.includes(JSON.stringify(snapshot.key).slice(1, -1))) {
      throw new ModelGatewayError('invalid_request')
    }
    const preview = Object.freeze(previewOf(snapshot.settings, wire))
    const prepared = Object.freeze({ preview })
    this.#prepared.set(prepared, { tested, wire })
    return prepared
  }

  /** 仅认可本实例签发的原对象，单次消费，包括失败和取消。不会重试或变更协议。 */
  async send(prepared: PreparedModelRequest, signal?: AbortSignal): Promise<ModelReply> {
    const pending = this.#prepared.get(prepared)
    if (!pending) throw new ModelGatewayError('stale')
    this.#prepared.delete(prepared)
    const snapshot = await this.#vault.read()
    if (pending.tested !== this.#tested || prepared.preview.configId !== snapshot.settings.configId) {
      throw new ModelGatewayError('stale')
    }
    requireCredential(snapshot)
    return transmit(this.#fetch, snapshot, prepared.preview, pending.wire, signal)
  }
}
