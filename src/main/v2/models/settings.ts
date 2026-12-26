import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import {
  MODEL_PRESETS, MODEL_PROVIDERS,
  type ModelProfile, type ModelSettings, type SaveModelSettings
} from '../../../shared/v2/model'
import { ModelGatewayError } from './error'

export interface KeyStorage {
  isAsyncEncryptionAvailable(): Promise<boolean>
  encryptStringAsync(plainText: string): Promise<Buffer>
  decryptStringAsync(encrypted: Buffer): Promise<{ result: string }>
  getSelectedStorageBackend?(): string
}

const profileSchema = z.strictObject({
  provider: z.enum(MODEL_PROVIDERS),
  baseUrl: z.string().trim().min(1).max(512),
  model: z.string().trim().min(1).max(200).regex(/^[a-z0-9_.:@/-]+$/i),
  protocol: z.enum(['auto', 'chat', 'responses', 'ollama']),
  timeoutMs: z.int().min(1000).max(300_000)
})
const keySchema = z.string().min(1).max(2048).regex(/^[\x21-\x7e]+$/)
const saveSchema = profileSchema.extend({
  apiKey: keySchema.optional(),
  keyMode: z.enum(['memory', 'encrypted', 'remove']).optional()
})
const fileSchema = z.strictObject({
  version: z.literal(1),
  profile: profileSchema,
  nonce: z.uuid(),
  encryptedKey: z.base64().max(32_768).nullable()
})
const envelopeSchema = z.strictObject({ configId: z.string(), key: keySchema })
type Stored = z.infer<typeof fileSchema>
export interface Snapshot {
  settings: ModelSettings
  key: string | undefined
}
interface Vault extends Snapshot {
  file: Stored
}

function normalized(profile: ModelProfile): ModelProfile {
  const fail = () => new ModelGatewayError('invalid_endpoint')
  const raw = profile.baseUrl
  if (!/^https?:\/\/[A-Za-z0-9.:[\]-]+(?:\/[\w.~-]*)*$/i.test(raw)
    || /\/\.{1,2}(?:\/|$)/.test(raw) || !URL.canParse(raw)) throw fail()
  const url = new URL(raw)
  // Normalize localhost to a numeric address. Do not rely on host resolution for cleartext HTTP.
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (local && !/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(raw)) throw fail()
  if (url.protocol === 'http:' && !local) throw fail()
  if (url.hostname === 'localhost' && url.protocol === 'http:') url.hostname = '127.0.0.1'
  if (url.port === '0' || url.pathname.includes('//')) throw fail()
  const baseUrl = url.href.replace(/\/$/, '')
  if (/\/(?:chat\/completions|responses|models)$/i.test(baseUrl)) throw fail()
  const provider = profile.provider
  if (profile.protocol === 'ollama' && (provider !== 'ollama' || !local || baseUrl !== url.origin)) throw fail()
  if (isHosted(profile) && baseUrl !== MODEL_PRESETS[provider].baseUrl) throw fail()
  if ((provider === 'ollama' || provider === 'lmstudio') && !local) throw fail()
  return { ...profile, baseUrl }
}

function isHosted({ provider }: ModelProfile) {
  return provider === 'openai' || provider === 'deepseek' || provider === 'kimi'
}

export function requireCredential(snapshot: Snapshot) {
  if (snapshot.settings.keyState === 'locked') throw new ModelGatewayError('key_unavailable')
  if (isHosted(snapshot.settings) && !snapshot.key) throw new ModelGatewayError('key_required')
}

function configurationId(profile: ModelProfile, nonce: string) {
  // 只绑定随机代号和公开配置。无任何密钥摘要进入公开状态。
  return createHash('sha256').update(JSON.stringify([nonce, profile])).digest('hex')
}

function makeVault(file: Stored, key?: string, memoryNonce?: string): Vault {
  const keyState = memoryNonce ? 'memory' : !file.encryptedKey ? 'none' : key ? 'encrypted' : 'locked'
  const configId = configurationId(file.profile, memoryNonce ?? file.nonce)
  return { file, key, settings: { ...file.profile, configId, keyState, capabilities: null } }
}

export class ModelVault {
  readonly #directory: string
  readonly #filePath: string
  readonly #storage?: KeyStorage
  #current?: Vault
  #queue: Promise<void> = Promise.resolve()

  constructor(directory: string, storage?: KeyStorage) {
    this.#directory = directory
    this.#filePath = join(directory, 'model-profile-v2.json')
    this.#storage = storage
  }

  // Serialize reads with credential changes. Network I/O never holds this queue.
  #run<T>(operation: () => Promise<T>) {
    const next = this.#queue.then(operation)
    this.#queue = next.then(() => {}, () => {})
    return next
  }

  read(): Promise<Snapshot> {
    return this.#run(async () => {
      this.#current ??= await this.#load()
      return { settings: { ...this.#current.settings }, key: this.#current.key }
    })
  }

  save(input: SaveModelSettings): Promise<ModelSettings> {
    const parsed = saveSchema.safeParse(input)
    if (!parsed.success) return Promise.reject(new ModelGatewayError('invalid_settings'))
    return this.#run(async () => {
      const { apiKey, keyMode, ...rest } = parsed.data
      const profile = normalized(rest)
      const wantsKey = keyMode === 'memory' || keyMode === 'encrypted'
      if (wantsKey !== Boolean(apiKey)) throw new ModelGatewayError('invalid_settings')
      const current = this.#current ??= await this.#load()
      const old = current.file.profile
      const sameEndpoint = old.provider === profile.provider && old.baseUrl === profile.baseUrl
      const retain = !keyMode && sameEndpoint
      const key = retain ? current.key : apiKey
      const mode = retain ? current.settings.keyState : wantsKey ? keyMode : 'none'
      if (key && (profile.baseUrl.includes(key) || profile.model.includes(key))) {
        throw new ModelGatewayError('invalid_settings')
      }
      if (configurationId(profile, current.file.nonce) === configurationId(old, current.file.nonce)
        && key === current.key && mode === current.settings.keyState) return { ...current.settings }
      if (mode === 'locked') throw new ModelGatewayError('key_unavailable')
      const file: Stored = { version: 1, profile, nonce: randomUUID(), encryptedKey: null }
      if (mode === 'encrypted' && key) {
        try {
          const storage = await this.#availableStorage()
          const envelope = JSON.stringify({ configId: configurationId(profile, file.nonce), key })
          const encrypted = await storage.encryptStringAsync(envelope)
          file.encryptedKey = encrypted.toString('base64')
          if (!file.encryptedKey || !fileSchema.safeParse(file).success) throw new Error()
        } catch {
          throw new ModelGatewayError('key_unavailable')
        }
      }
      await this.#write(file)
      // Memory-only credentials use a fresh non-persisted binding, invalid after exit.
      this.#current = makeVault(file, key, mode === 'memory' ? randomUUID() : undefined)
      return { ...this.#current.settings }
    })
  }

  async #availableStorage(): Promise<KeyStorage> {
    const storage = this.#storage
    if (!storage || !(await storage.isAsyncEncryptionAvailable())
      || (process.platform === 'linux' && storage.getSelectedStorageBackend?.() === 'basic_text')) {
      throw new ModelGatewayError('key_unavailable')
    }
    return storage
  }

  async #load(): Promise<Vault> {
    try {
      const info = await stat(this.#filePath)
      if (!info.isFile() || info.size > 64 * 1024) throw new Error()
      const saved = fileSchema.parse(JSON.parse(await readFile(this.#filePath, 'utf8')))
      saved.profile = normalized(saved.profile)
      if (saved.encryptedKey === null) return makeVault(saved)
      if (!saved.encryptedKey) throw new Error()
      try {
        const storage = await this.#availableStorage()
        const decrypted = await storage.decryptStringAsync(Buffer.from(saved.encryptedKey, 'base64'))
        const { configId, key } = envelopeSchema.parse(JSON.parse(decrypted.result))
        if (configId !== configurationId(saved.profile, saved.nonce)) throw new Error()
        return makeVault(saved, key)
      } catch {
        return makeVault(saved)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw new ModelGatewayError('settings_unavailable')
      const { model, baseUrl } = MODEL_PRESETS.openai
      const profile: ModelProfile = { provider: 'openai', baseUrl, model, protocol: 'auto', timeoutMs: 90_000 }
      return makeVault({ version: 1, profile, nonce: randomUUID(), encryptedKey: null })
    }
  }

  async #write(value: Stored) {
    const temp = this.#filePath + '.' + randomUUID() + '.tmp'
    let own = false
    try {
      await mkdir(this.#directory, { recursive: true, mode: 0o700 })
      await writeFile(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600 })
      own = true
      await rename(temp, this.#filePath)
    } catch {
      if (own) await unlink(temp).catch(() => {})
      throw new ModelGatewayError('settings_unavailable')
    }
  }
}
