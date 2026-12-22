import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export async function ensureDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true })
}

export async function readJsonFile<T>(path: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return fallback
    if (error instanceof SyntaxError) throw new Error('本地数据格式异常，已保留原文件')
    throw error
  }
}

export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await ensureDirectory(dirname(path))
  const temporary = path + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(temporary, JSON.stringify(value) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    // 索引器等外部读取者可能短暂占用目标。只重试本地替换，不重发分析请求。
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(temporary, path)
        break
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes(code ?? '') || attempt >= 4) {
          throw error
        }
        await delay(10 * 2 ** attempt)
      }
    }
  } finally {
    await unlink(temporary).catch(() => undefined)
  }
}

export function nowIso(): string {
  return new Date().toISOString()
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;')
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

export function safeDetail(value: string, maxLength = 8_000): string {
  return value.length > maxLength ? `${value.slice(0, maxLength)}\n…[已截断]` : value
}
