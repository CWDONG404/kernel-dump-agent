import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const executable = resolve('resources/native/dump-engine.exe')
const dir = await mkdtemp(join(tmpdir(), 'kda-engine-'))
const file = join(dir, '合成样本 invalid.dmp')
const request = { type: 'analyze.start', dumpPath: file, symbolCache: dir, symbolServer: '' }
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  !/^(_NT_|DBGHELP_|.*(SECRET|TOKEN|API_KEY|PASSWORD)$)/i.test(name)))

function reject(input, status) {
  const result = spawnSync(executable, [], {
    env, cwd: dir, windowsHide: true, timeout: 30_000, encoding: 'utf8', input: JSON.stringify(input) + '\n'
  })
  if (result.error) throw result.error
  assert.equal(result.status, status)
  const events = result.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line))
  assert.equal(events.at(-1).type, 'fatal')
  assert.ok(!events.some(event => event.type === 'metadata'))
  assert.ok(!events.some(event => event.type === 'command.output'))
}

try {
  await writeFile(file, Buffer.from('PAGE-not-a-windows-dump'))
  reject({}, 4)
  reject({ ...request, symbolServer: 'https://example.invalid/' }, 5)
  reject({ ...request, symbolCache: dir + '*bad' }, 5)
  reject(request, 13)
  console.log('通过 4 项原生引擎检查 · 无效协议、未知符号源、无效缓存路径、损坏的合成转储')
} finally {
  await rm(dir, { recursive: true, force: true, maxRetries: 3 })
}
