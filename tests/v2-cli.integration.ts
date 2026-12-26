import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { localTarget } from '../src/main/v2/files'
import { faultAccessFixture } from '../src/main/v2/lab-fixture.mjs'
import { stopCode } from '../src/shared/v2/case'

// 独立运行，要求已构建原生引擎。子进程只接收自建目录和项目内合成数据。
test('命令行从独立工作目录实读合成 x64 转储，默认隐藏标识并拒绝无效样本', async t => {
  const root = await localTarget(resolve('.tmp'), 'directory-or-new')
  await mkdir(root, { recursive: true })
  const cwd = await mkdtemp(join(root, 'kda-cli-'))
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 4 }))
  const env: NodeJS.ProcessEnv = { TEMP: cwd, TMP: cwd, USERPROFILE: cwd, LOCALAPPDATA: cwd, APPDATA: cwd }
  for (const name of ['SystemRoot', 'WINDIR', 'SystemDrive']) if (process.env[name]) env[name] = process.env[name]
  const sample = 'PRIVATE_TEST_FILE 甲.dmp'
  const fixture = faultAccessFixture('image')
  const digest = createHash('sha256').update(fixture).digest('hex')
  await writeFile(join(cwd, sample), fixture, { flag: 'wx' })
  await writeFile(join(cwd, 'PRIVATE_TEST_FILE 乙.dmp'), Buffer.from('MDMP'), { flag: 'wx' })
  function run(...args: string[]) {
    const result = spawnSync(process.execPath, ['--import', 'tsx', resolve('scripts/v2-analyze.ts'), ...args], {
      cwd, env, windowsHide: true, timeout: 60_000, encoding: 'utf8'
    })
    if (result.error) throw result.error
    assert.doesNotMatch(result.stderr + result.stdout, /PRIVATE_TEST_FILE|kda-cli-|v2-analyze\.ts:/i)
    assert.ok(!result.stdout.toLowerCase().includes(digest))
    return result
  }
  const normal = run(sample)
  assert.equal(normal.status, 0, normal.stderr)
  const view = JSON.parse(normal.stdout)
  assert.equal(view.source, '本机 DbgEng')
  assert.equal(view.replay, false)
  assert.equal(view.samples[0].stop, stopCode(0x7e))
  assert.ok(view.samples[0].candidates.length)
  assert.doesNotMatch(normal.stdout, /ExampleIO|ntoskrnl|0xffff|KDA-[A-F0-9]{12}/i)
  const named = run('--include-local-details', join(cwd, sample))
  assert.equal(named.status, 0, named.stderr)
  assert.match(named.stdout, /ExampleIO\.sys/i)
  assert.match(named.stderr, /敏感/)
  const invalid = run('PRIVATE_TEST_FILE 乙.dmp')
  assert.equal(invalid.status, 1)
  assert.equal(invalid.stdout, '')
  assert.match(invalid.stderr, /PAGEDU64/)
})
