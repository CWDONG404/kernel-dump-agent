import { createHash } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import { lstat, mkdir, open, rmdir, unlink } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import type { CaseFile, FileInfo } from '../../shared/v2/case'
import { hashFile, inspect, localTarget, verifyStamp } from './files'
import { addSample, newCase } from './journal'
import { faultAccessFixture } from './lab-fixture.mjs'

// 版本与 A/B 顺序属于历史案件的身份。新场景不能覆盖已存档的生成规则。
const samples = [
  { id: 'A', mode: 'image', name: '合成-A-访问异常.dmp' },
  { id: 'B', mode: 'null', name: '合成-B-访问异常.dmp' }
] as const
type Spec = (typeof samples)[number]
const changed = '实读演练的合成文件已变化或无法核验。已停止读取，请保留历史并重新开始演练。'
const root = (dataDir: string) => resolve(dataDir, 'lab-samples')
const folder = (dataDir: string, file: CaseFile) => join(root(dataDir), z.uuid().parse(file.id))
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex')

export function rejectLabPath(dataDir: string, path: string) {
  if (resolve(path).toLowerCase().startsWith(root(dataDir).toLowerCase() + sep)) {
    throw new Error('实读演练目录仅供本机合成样本使用。请在历史中打开演练或选择其他转储。')
  }
}

async function ensureDirectory(path: string, fresh: boolean) {
  await localTarget(path, 'directory-or-new')
  try {
    await mkdir(path, { mode: 0o700 })
  } catch (error) {
    if (fresh || (error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  await localTarget(path, 'directory')
}

async function generate(dir: string, spec: Spec): Promise<FileInfo> {
  const path = await localTarget(join(dir, spec.name), 'file-or-new')
  const bytes = faultAccessFixture(spec.mode)
  const output = await open(path, 'wx', 0o600)
  let original: BigIntStats
  try {
    await output.writeFile(bytes)
    original = await output.stat({ bigint: true })
  } finally {
    await output.close()
  }
  const info = await inspect(path)
  const now = await lstat(path, { bigint: true })
  if (original.ino !== now.ino || original.dev !== now.dev) throw new Error(changed)
  return { ...info, lab: spec.mode, sha256: digest(bytes) }
}

// 不接受来自渲染层或历史记录的自定义路径、目标、内容或摘要。删除也必须通过同一套检查。
async function verifyOwned(dir: string, spec: Spec, info: FileInfo, signal: AbortSignal) {
  const path = join(dir, spec.name)
  const expected = faultAccessFixture(spec.mode)
  if (info.lab !== spec.mode || info.path !== path || info.name !== spec.name ||
    info.bytes !== expected.length || info.sha256 !== digest(expected)) throw new Error(changed)
  await verifyStamp(info)
  if ((await lstat(path)).nlink !== 1) throw new Error(changed)
  await hashFile(info, signal)
}

export async function verifyLab(dataDir: string, file: CaseFile, signal: AbortSignal) {
  if (file.lab !== 'access-v1' || file.replay || file.samples.length !== samples.length) throw new Error(changed)
  try {
    for (const [index, spec] of samples.entries()) {
      const s = file.samples[index]!
      if (s.id !== spec.id || s.roots.length || s.publicSymbols || s.publicRoots?.length) throw new Error(changed)
      await verifyOwned(folder(dataDir, file), spec, s.file, signal)
    }
  } catch {
    signal.throwIfAborted()
    throw new Error(changed)
  }
}

export async function createLab(dataDir: string, signal: AbortSignal): Promise<CaseFile> {
  signal.throwIfAborted()
  const file = newCase('实读演练 · 同一位置的两次访问异常')
  file.lab = 'access-v1'
  const dir = folder(dataDir, file)
  await ensureDirectory(root(dataDir), false)
  await ensureDirectory(dir, true)
  try {
    for (const spec of samples) {
      signal.throwIfAborted()
      addSample(file, await generate(dir, spec))
    }
    await verifyLab(dataDir, file, signal)
    return file
  } catch (error) {
    await removeLab(dataDir, file)
    throw error
  }
}

// 仅逐个清理程序创建并仍能核对身份的文件。拒绝递归清理、替换件、额外文件和其他案件目录。
export async function removeLab(dataDir: string, file: CaseFile) {
  if (file.lab !== 'access-v1' || file.replay || !z.uuid().safeParse(file.id).success) return false
  const dir = folder(dataDir, file)
  const signal = new AbortController().signal
  for (const [index, spec] of samples.entries()) {
    const s = file.samples[index]
    if (s?.id !== spec.id) continue
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await verifyOwned(dir, spec, s.file, signal)
        await verifyStamp(s.file)
        await unlink(join(dir, spec.name))
        break
      } catch (error) {
        // 刚关闭的 DbgEng 可能仍短暂占用文件。再次尝试前须完整重验。
        if (!['EACCES', 'EPERM', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) break
        await delay(80)
      }
    }
  }
  try {
    await localTarget(dir, 'directory')
    await rmdir(dir)
    return true
  } catch {
    return false
  }
}
