import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EnginePool } from '../../src/main/v2/bridge'
import { Collector } from '../../src/main/v2/collector'
import { hashFile, inspect } from '../../src/main/v2/files'
import { addSample, Journal, newCase } from '../../src/main/v2/journal'
import { openLocalFile, sameFile } from '../../src/main/v2/symbol-source/identity'
import type { Replay } from '../../src/shared/v2/case'
import { practice, fresh } from '../v2-harness'
import { sha } from '../eval-lab/schema'

export const project = fileURLToPath(new URL('../../', import.meta.url))
export type NativeCase = 'fault-target' | 'power-target' | 'pnp-state'
export type Scenario = Replay | NativeCase
type Fixtures = Partial<Record<NativeCase, [Buffer, Buffer]>>
export const assets = [
  ['ntoskrnl.exe', 'C90790D61047000', '945b23dbe1c67bb89dd9ed1428d1779d31857c92803696642de5bb921c0cc9f8'],
  [
    'ntkrnlmp.pdb',
    'EE6818EBC82F1F08BA8EBB2FD12196C01',
    '5b55c36b3bb0e17c6b710636ef8b4c8ec315caf3588fd8bba65ac93bb59d23e3'
  ]
] as const

// 只接受与 v2-desktop-test.mjs 相同的两份缓存，不枚举、不沿用整个缓存、绝不下载。
export async function copyCache(root: string) {
  const cache = join(root, 'verified')
  for (const [name, id, digest] of assets) {
    const legacy = name === 'ntoskrnl.exe' ? 'ntkrnlmp.exe' : name
    let bytes: Buffer | undefined
    for (const path of [
      join(project, '.tmp', 'v2-public-22621', name, id, name),
      join(project, '.tmp', 'public-check', 'cache', legacy, id, legacy)
    ]) {
      const handle = await openLocalFile(path, name.endsWith('.pdb') ? 'pdb' : 'kernel').catch((error) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      })
      if (!handle) continue
      try {
        assert((await handle.stat()).size <= 128 * 1024 * 1024)
        bytes = await handle.readFile()
        await sameFile(handle, path)
        assert.equal(sha(bytes), digest, '缓存内容不匹配。未启动引擎或下载资料。')
      } finally {
        await handle.close()
      }
      break
    }
    assert(bytes, '--public-cache 需要项目中已核验的 22621.382 公开 PE 与 PDB。未发起下载。')
    await mkdir(join(cache, name, id), { recursive: true })
    await writeFile(join(cache, name, id, name), bytes, { flag: 'wx' })
  }
  return cache
}

export async function materials(root: string, native: boolean, publicCache: boolean) {
  const inputs: Fixtures = {}
  const cache = publicCache ? await copyCache(root) : undefined
  if (native || publicCache) {
    const modulePath = '../v2-native-fixture.mjs'
    const {
      faultAccessFixture,
      powerFixture
    }: {
      faultAccessFixture(kind: 'image' | 'null'): Buffer
      powerFixture(kind: 'power' | 'resume' | 'pnp'): Buffer
    } = await import(modulePath)
    inputs['fault-target'] = [faultAccessFixture('image'), faultAccessFixture('null')]
    if (cache) {
      inputs['power-target'] = [powerFixture('power'), powerFixture('resume')]
      const running = powerFixture('pnp')
      // 与 operations 的合成变体一致，仅改变构造器生成的第二个持锁线程的状态字节。
      running[0x17800 + 0x184] = 2
      inputs['pnp-state'] = [powerFixture('pnp'), running]
    }
  }
  const fingerprint = {
    samples: Object.entries(inputs).map(([scenario, pair]) => ({ scenario, sha256: pair.map(sha) })),
    cache: cache ? assets.map(([name, , sha256]) => ({ name, sha256 })) : []
  }
  async function open(scenario: Scenario) {
    if (scenario === 'similar' || scenario === 'counterexample' || scenario === 'partial') {
      return { ...(await practice(scenario)), close: async () => {} }
    }
    const fixtures = inputs[scenario]
    assert(fixtures, '本轮没有登记该合成样本')
    const workspace = await mkdtemp(join(root, 'trial-'))
    const pool = new EnginePool({ exe: join(project, 'resources/native/dump-engine.exe'), scratch: workspace })
    const file = newCase('TRACE_PRIVATE')
    const journal = new Journal(file)
    const collector = new Collector(journal, { pool })
    try {
      for (const [i, data] of fixtures.entries()) {
        const path = join(workspace, 'TRACE_PRIVATE_' + i + '.dmp')
        await writeFile(path, data, { flag: 'wx' })
        const sample = addSample(file, await inspect(path))
        if (cache && scenario !== 'fault-target') sample.roots = [cache]
      }
      await collector.initial(file.samples, fresh())
      for (const sample of file.samples) {
        assert(
          sample.open && sample.moduleCoverage === 'complete',
          '合成转储初查失败 ' + (sample.error ?? sample.status)
        )
        if (sample.roots.length) {
          await collector.resymbol(sample, ['m0'], fresh(), '核验合成电源样本的内核类型')
          assert.equal(sample.modules[0]?.symbolState, 'matched')
        }
      }
      return {
        file,
        journal,
        collector,
        close: async () => {
          pool.close()
          for (const [i, sample] of file.samples.entries()) {
            assert.equal(await hashFile(sample.file, fresh()), sha(fixtures[i]!), '实验期间合成样本发生变化')
          }
        }
      }
    } catch (error) {
      pool.close()
      throw error
    }
  }
  return { fingerprint, open }
}

// 固定本轮实际执行的脚本和引擎，重复运行比较不依赖 Git 或分支名称。
export async function versions(native: boolean) {
  const sources = [
    'scripts/v2-eval.ts',
    'scripts/v2-harness.ts',
    'scripts/eval-lab/schema.ts',
    'scripts/eval-lab/budget.ts',
    'src/shared/bugcheck.ts',
    'package-lock.json',
    ...['material', 'design', 'observation', 'experiment', 'service', 'review'].map((n) => 'scripts/v2-eval/' + n + '.ts'),
    ...[
      'agent',
      'model-facts',
      'bridge',
      'collector',
      'reload-dependencies',
      'files',
      'journal',
      'judgment',
      'named',
      'vault',
      'planning',
      'reasoning',
      'thread-progress',
      'frame-window',
      'access-peer',
      'replay',
      'symbol-source/identity',
      'models/index',
      'models/settings',
      'models/transport',
      'models/probes',
      'models/protocol',
      'models/error'
    ].map((n) => 'src/main/v2/' + n + '.ts'),
    ...[
      'case', 'handoff', 'operation', 'scene', 'model', 'native', 'lab', 'stack', 'symbols',
      'inpage', 'live', 'module-record', 'pair-order'
    ].map((n) => 'src/shared/v2/' + n + '.ts')
  ]
  const runtime: Record<string, string> = {}
  if (native) {
    sources.push('scripts/fixture-dump.mjs', 'scripts/v2-native-fixture.mjs', 'src/main/v2/lab-fixture.mjs')
    const dir = join(project, 'resources/native')
    for (const name of [
      'dump-engine.exe',
      'dbgcore.dll',
      'dbgeng.dll',
      'dbghelp.dll',
      'dbgmodel.dll',
      'msdia140.dll'
    ]) {
      runtime[name] = sha(await readFile(join(dir, name)))
    }
    const stamp = JSON.parse(await readFile(join(dir, 'dbgeng-runtime.json'), 'utf8'))
    assert.equal(stamp.workerSha256?.toLowerCase(), runtime['dump-engine.exe'], '本机引擎构建记录不一致')
    runtime.version = stamp.version
  }
  const code = sha(
    JSON.stringify(await Promise.all(sources.map(async (name) => sha(await readFile(join(project, name))))))
  )
  return { node: process.version, platform: process.platform, code, runtime }
}
