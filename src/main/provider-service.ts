import { safeStorage } from 'electron'
import { join } from 'node:path'
import {
  AppSettingsSchema,
  ProviderIdSchema,
  type AppSettings,
  type ProviderId,
  type ProviderPublicState
} from '../shared/contracts'
import { readJsonFile, writeJsonAtomic } from './utils'

export interface ProviderPreset {
  id: ProviderId
  name: string
  baseUrl: string
  defaultModel: string
}

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: 'kimi-open-cn',
    name: 'Kimi 开放平台（国内）',
    baseUrl: 'https://api.moonshot.cn/v1',
    defaultModel: 'kimi-k3'
  },
  {
    id: 'kimi-open-global',
    name: 'Kimi Open Platform（国际）',
    baseUrl: 'https://api.moonshot.ai/v1',
    defaultModel: 'kimi-k3'
  },
  {
    id: 'kimi-code',
    name: 'Kimi Code',
    baseUrl: 'https://api.kimi.com/coding/v1',
    defaultModel: 'k3.1-pro'
  }
] as const

interface CredentialRecord {
  encrypted: string
}

type CredentialFile = Partial<Record<ProviderId, CredentialRecord>>

export class ProviderService {
  private readonly models = new Map<ProviderId, string>()
  getModel(providerId: ProviderId) {
    return this.models.get(providerId) ?? this.getPreset(providerId).defaultModel
  }
  private readonly settingsPath: string
  private readonly credentialsPath: string

  private readonly environmentKey?: string

  constructor(userDataPath: string) {
    // 只识别明确的 Kimi Code 凭据。禁止跨站点尝试同一个密钥。
    const key = process.env['KIMI_API_KEY']?.trim()
    if (key?.startsWith('sk-kimi-') && key.length <= 512) this.environmentKey = key
    this.settingsPath = join(userDataPath, 'settings.json')
    this.credentialsPath = join(userDataPath, 'credentials.json')
  }

  async getSettings(): Promise<AppSettings> {
    const raw = await readJsonFile<unknown>(this.settingsPath, this.environmentKey
      ? { selectedProviderId: 'kimi-code' } : {})
    return AppSettingsSchema.parse(raw)
  }

  async saveSettings(settings: AppSettings): Promise<AppSettings> {
    const parsed = AppSettingsSchema.parse(settings)
    await writeJsonAtomic(this.settingsPath, parsed)
    return parsed
  }

  private envKey(providerId: ProviderId, settings: AppSettings) {
    return providerId === 'kimi-code' && settings.useEnvironmentKey !== false ? this.environmentKey : undefined
  }

  async listPublicState(): Promise<ProviderPublicState[]> {
    const [settings, credentials] = await Promise.all([
      this.getSettings(),
      readJsonFile<CredentialFile>(this.credentialsPath, {})
    ])
    return PROVIDER_PRESETS.map((preset) => ({
      ...preset,
      configured: Boolean(credentials[preset.id] || this.envKey(preset.id, settings)),
      environmentAvailable: preset.id === 'kimi-code' && Boolean(this.environmentKey),
      credentialSource: credentials[preset.id] ? 'local' : this.envKey(preset.id, settings) ? 'environment' : undefined,
      maskedKey: credentials[preset.id] ? '已配置' : undefined,
      defaultModel: this.getModel(preset.id),
      selected: settings.selectedProviderId === preset.id
    }))
  }

  async saveKey(providerId: ProviderId, key: string): Promise<ProviderPublicState[]> {
    ProviderIdSchema.parse(providerId)
    const normalized = key.trim()
    if (normalized.length < 8 || normalized.length > 512) throw new Error('API Key 长度不符合预期')
    if (!(await safeStorage.isAsyncEncryptionAvailable())) throw new Error('Windows 凭据加密当前不可用')
    const encrypted = await this.encrypt(normalized)
    const credentials = await readJsonFile<CredentialFile>(this.credentialsPath, {})
    credentials[providerId] = { encrypted: encrypted.toString('base64') }
    this.models.delete(providerId)
    await writeJsonAtomic(this.credentialsPath, credentials)
    return this.listPublicState()
  }

  async deleteKey(providerId: ProviderId): Promise<ProviderPublicState[]> {
    ProviderIdSchema.parse(providerId)
    const credentials = await readJsonFile<CredentialFile>(this.credentialsPath, {})
    delete credentials[providerId]
    this.models.delete(providerId)
    await writeJsonAtomic(this.credentialsPath, credentials)
    return this.listPublicState()
  }

  async getKey(providerId: ProviderId): Promise<string | null> {
    ProviderIdSchema.parse(providerId)
    const credentials = await readJsonFile<CredentialFile>(this.credentialsPath, {})
    const record = credentials[providerId]
    if (!record) return this.envKey(providerId, await this.getSettings()) ?? null
    if (!(await safeStorage.isAsyncEncryptionAvailable())) throw new Error('Windows 凭据解密当前不可用')
    return this.decrypt(Buffer.from(record.encrypted, 'base64'))
  }

  getPreset(providerId: ProviderId): ProviderPreset {
    const parsed = ProviderIdSchema.parse(providerId)
    const preset = PROVIDER_PRESETS.find((candidate) => candidate.id === parsed)
    if (!preset) throw new Error('未知 Kimi 提供商')
    return preset
  }

  async testConnection(
    providerId: ProviderId,
    candidateKey?: string
  ): Promise<{ ok: boolean; model?: string; message: string }> {
    const preset = this.getPreset(providerId)
    const key = candidateKey?.trim() || (await this.getKey(providerId))
    if (!key) return { ok: false, message: '尚未配置 API Key' }
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 15_000)
    try {
      const response = await fetch(`${preset.baseUrl}/models`, {
        headers: { Authorization: `Bearer ${key}` },
        redirect: 'error',
        signal: controller.signal
      })
      if (!response.ok) {
        return { ok: false, message: `连接失败：HTTP ${response.status}` }
      }
      const body = (await response.json()) as { data?: Array<{ id?: string }> }
      const models = (body.data ?? []).map((item) => item.id).filter((id): id is string => Boolean(id))
      const preferences = providerId === 'kimi-code' ? ['k3.1-pro', 'k3', 'k3-256k', 'kimi-for-coding'] : ['kimi-k3', 'kimi-k3.1-pro']
      const model = preferences.find((candidate) => models.includes(candidate))
      if (!model) return { ok: false, message: 'Key 有效，但模型列表中没有可用 K3' }
      if (!candidateKey?.trim()) this.models.set(providerId, model)
      return { ok: true, model, message: `连接成功，可用模型：${model}` }
    } catch (error) {
      const message = error instanceof Error && error.name === 'AbortError' ? '连接超时' : '无法连接到所选 Kimi 端点'
      return { ok: false, message }
    } finally {
      clearTimeout(timeout)
    }
  }

  private async encrypt(value: string): Promise<Buffer> {
    return safeStorage.encryptStringAsync(value)
  }

  private async decrypt(value: Buffer): Promise<string> {
    return (await safeStorage.decryptStringAsync(value)).result
  }
}
