import { get } from 'node:https'
import type { IncomingMessage } from 'node:http'
import { MAX_PUBLIC_PDB_BYTES } from './identity'
import {
  kernelImageKey, pdbKey, planPublicKernelImage, planPublicSymbols, type PublicKernelImageRequest, type PublicSymbolRequest
} from './requests'

export type FetchFailure = 'denied' | 'not-found' | 'mismatch' | 'invalid' | 'timeout' | 'cancelled' | 'too-large' | 'failed'
export type NetworkConsent = { approved: boolean; signal?: AbortSignal; timeoutMs?: number }
export type Source = 'none' | 'microsoft' | 'cache'
export const MAX_PE_BYTES = 128 * 1024 * 1024

export class SymbolError extends Error {
  constructor(readonly status: FetchFailure, detail: string) { super(detail) }
}

// 不打印异常对象。底层网络异常可能包含限时下载地址，本地错误可能包含私有文件路径。
export function failure(error: unknown, signal?: AbortSignal) {
  if (signal?.aborted) {
    if (signal.reason?.name === 'TimeoutError') return { status: 'timeout' as const, detail: '访问公共符号服务超时' }
    return { status: 'cancelled' as const, detail: '用户已取消补充符号' }
  }
  if (error instanceof SymbolError) return { status: error.status, detail: error.message }
  return { status: 'failed' as const, detail: '访问公共符号或本机缓存失败，请检查网络及目录权限' }
}

export function requestSignal(options: NetworkConsent): AbortSignal {
  const ms = options.timeoutMs
  const timeout = AbortSignal.timeout(ms && Number.isSafeInteger(ms) && ms > 0 ? Math.min(ms, 60_000) : 45_000)
  return options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
}

// 只有主进程内部的测试会替换该传输层。IPC 和模型均不接收 URL、Header 或代理参数。
export const symbolHttp = {
  get(url: string, signal: AbortSignal, range?: string): Promise<IncomingMessage> {
    return new Promise((resolve, reject) => {
      const headers: Record<string, string> = { 'Accept-Encoding': 'identity', 'User-Agent': 'KernelDumpAgent/2' }
      if (range) headers.Range = range
      const req = get(url, {
        agent: false, rejectUnauthorized: true, minVersion: 'TLSv1.2', headers, signal, maxHeaderSize: 16_384
      }, resolve)
      req.once('error', reject)
    })
  }
}

const ROOT = 'https://msdl.microsoft.com/download/symbols/'
const REDIRECT_PATH = /^https:\/\/vsblobprod[a-z]{2,7}su\d{1,2}shard\d{1,3}\.blob\.core\.windows\.net\/b-[a-f0-9]{32}\/[a-f0-9]{66}\.blob\?[^#\\\s]+$/i
const SAS_FIELDS = new Set([
  'sv', 'sr', 'sig', 'skoid', 'sktid', 'skt', 'ske', 'sks', 'skv', 'se', 'st', 'sp', 'spr',
  'rscl', 'rscd', 'rscc', 'rsct', 'rsce'
])

// 只接受首个微软服务响应给出的只读 Blob SAS。不接受任意 Azure 域、第二跳或 HTTP。
function allowedRedirect(value: string | undefined): value is string {
  if (!value || value.length > 4096 || !REDIRECT_PATH.test(value)) return false
  const query = new URL(value).searchParams
  for (const key of query.keys()) {
    if (!SAS_FIELDS.has(key) || query.getAll(key).length !== 1) return false
  }
  return query.get('sr') === 'b' && query.get('sp') === 'r' &&
    Boolean(query.get('sig') && query.get('se') && query.get('sv'))
}

export class MicrosoftFile {
  private current: string
  private readonly isImage: boolean
  private redirected = false
  private requests = 0
  private tag?: string
  private total?: number
  get fileSize() { return this.total }
  bytes = 0
  constructor(
    item: PublicSymbolRequest | PublicKernelImageRequest, private readonly signal: AbortSignal,
    private readonly purpose: 'pdb' | 'metadata' | 'kernel' = 'pdbName' in item ? 'pdb' : 'metadata'
  ) {
    const normalized = 'pdbName' in item ? planPublicSymbols([item])[0] : planPublicKernelImage(item)
    if (!normalized) throw new SymbolError('denied', '不是已批准的公共符号请求')
    const name = 'pdbName' in normalized ? normalized.pdbName : normalized.moduleName
    const key = 'pdbName' in normalized ? pdbKey(normalized) : kernelImageKey(normalized)
    this.isImage = !('pdbName' in normalized)
    if (this.isImage === (purpose === 'pdb')) throw new SymbolError('denied', '请求用途与文件类型不符')
    this.current = ROOT + name + '/' + key + '/' + name
  }

  private async connect(range?: string): Promise<IncomingMessage> {
    this.signal.throwIfAborted()
    const response = await symbolHttp.get(this.current, this.signal, range)
    if ([301, 302, 303, 307, 308].includes(response.statusCode ?? 0)) {
      response.destroy()
      const location = response.headers.location
      if (this.redirected || this.requests !== 1 || !allowedRedirect(location)) {
        throw new SymbolError('denied', '微软符号服务返回未批准的重定向，已停止')
      }
      this.redirected = true
      this.current = location
      return this.connect(range)
    }
    return response
  }

  async readRange(offset: number, length: number) {
    if (this.purpose !== 'metadata' || this.requests >= 3 || !Number.isSafeInteger(offset) || !Number.isSafeInteger(length) ||
        offset < 0 || length <= 0 || length > 8192 || offset + length > MAX_PE_BYTES) {
      throw new SymbolError('invalid', '映像元数据偏移或尺寸无效')
    }
    const data = Buffer.alloc(length)
    let position = 0
    await this.transfer(length, async chunk => { position += chunk.copy(data, position) }, { offset })
    return data
  }

  async readFile(write: (chunk: Buffer) => Promise<void>) {
    if (this.purpose === 'metadata' || this.requests !== 0) {
      throw new SymbolError('denied', '本次请求未授权完整下载或已使用')
    }
    await this.transfer(this.isImage ? MAX_PE_BYTES : MAX_PUBLIC_PDB_BYTES, write)
  }

  private async transfer(limit: number, write: (chunk: Buffer) => Promise<void>, part?: { offset: number }) {
    const range = part ? 'bytes=' + part.offset + '-' + (part.offset + limit - 1) : undefined
    this.requests++
    const response = await this.connect(range)
    try {
      const status = response.statusCode
      if (status === 404) throw new SymbolError('not-found', '微软公开目录未找到此版本的未压缩文件')
      if (status === 401 || status === 403) throw new SymbolError('denied', '公共下载服务拒绝访问')
      if (part && status === 200) throw new SymbolError('failed', '服务器未支持分段读取，已拒绝下载完整内核映像')
      if (status !== (part ? 206 : 200)) throw new SymbolError('failed', '微软符号服务未正常响应')
      const headers = response.headers
      if (headers['content-encoding'] && headers['content-encoding'] !== 'identity') {
        throw new SymbolError('invalid', '不接受编码或压缩响应')
      }
      const size = headers['content-length']
      if (size !== undefined && (!/^\d+$/.test(size) || !Number.isSafeInteger(Number(size)))) {
        throw new SymbolError('invalid', '下载长度无效')
      }
      if (Number(size) > limit) throw new SymbolError('too-large', '公共文件超过大小限制')
      if (part) {
        const fields = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(headers['content-range'] ?? '')
        const total = Number(fields?.[3])
        if (!fields || Number(fields[1]) !== part.offset || Number(fields[2]) !== part.offset + limit - 1 ||
            !Number.isSafeInteger(total) || total < part.offset + limit || total > MAX_PE_BYTES ||
            (size !== undefined && Number(size) !== limit)) {
          throw new SymbolError('invalid', '服务器没有返回本次核验所需的精确范围')
        }
        if (this.requests === 1) {
          this.total = total
          this.tag = headers.etag
          if (!this.redirected && (!this.tag || /^W\//i.test(this.tag))) {
            throw new SymbolError('invalid', '服务器未提供可跨分段核对的映像版本')
          }
        } else if (this.total !== total || this.tag !== headers.etag) {
          throw new SymbolError('mismatch', '公共映像在分段读取时已变化')
        }
      } else if (this.isImage && (!size || Number(size) < 8192)) {
        throw new SymbolError('invalid', '内核映像没有可核验的完整文件长度')
      } else if (headers['content-range']) {
        throw new SymbolError('invalid', '公共符号文件只返回了部分内容')
      }
      let received = 0
      for await (const chunk of response) {
        this.signal.throwIfAborted()
        if (!Buffer.isBuffer(chunk)) throw new SymbolError('invalid', '未收到公共符号二进制数据')
        received += chunk.length
        this.bytes += chunk.length
        if (received > limit) throw new SymbolError('too-large', '下载内容超过大小限制')
        await write(chunk)
      }
      this.signal.throwIfAborted()
      if (!response.complete || received === 0 || (size !== undefined && received !== Number(size)) ||
          (part && received !== limit)) {
        throw new SymbolError('invalid', '收到的数据不完整，未写入公共缓存')
      }
    } finally {
      response.destroy()
    }
  }
}
