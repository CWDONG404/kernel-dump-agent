import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { fixtureDump } from './fixture-dump.mjs'

const executable = resolve('resources/native/dump-engine.exe')
const dir = await mkdtemp(join(tmpdir(), 'kda-engine-'))
const file = join(dir, '合成样本 invalid.dmp')
const request = { type: 'analyze.start', dumpPath: file, symbolCache: dir, symbolServer: '' }
const env = { TEMP: dir, TMP: dir, USERPROFILE: dir, LOCALAPPDATA: dir, APPDATA: dir }
for (const name of ['SystemRoot', 'WINDIR', 'SystemDrive', 'ComSpec']) {
  if (process.env[name]) env[name] = process.env[name]
}

function run(input, status) {
  const result = spawnSync(executable, [], {
    env, cwd: dir, windowsHide: true, timeout: 30_000, encoding: 'utf8', input: JSON.stringify(input) + '\n'
  })
  if (result.error) throw result.error
  assert.equal(result.status, status)
  const events = result.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line))
  return events
}

function reject(input, status) {
  const events = run(input, status)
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
  for (const options of [{}, { conflict: true }, { noOwner: true }, { withoutContext: true }, { withPage: true },
    { code: 0x3b }, { code: 0x133 }, { code: 0x9f }]) {
    const data = fixtureDump(options)
    await writeFile(file, data)
    const events = run(request, 0)
    assert.ok((await readFile(file)).equals(data), '不得修改输入文件')
    assert.ok(events.some(e => e.type === 'metadata' && e.architecture === 'x64' && e.dumpClass === 'kernel small dump'))
    const order = events.filter(e=>e.type==='command.output').map(e=>e.command)
    assert.ok(order.indexOf('ReadBugCheckData') >= 0 && order.indexOf('ReadBugCheckData') < order.indexOf('KernelSymbols'))
    assert.ok(order.includes('lm t n') && order.includes('kv'))
    assert.ok(!order.some(command=>command.startsWith('!')), '不应调用未随包提供的扩展')
    const output = command => events.find(e=>e.command===command)?.output ?? ''
    assert.ok(output('ReadBugCheckData').startsWith('Bugcheck code ' + (options.code ?? 0x7e).toString(16).toUpperCase().padStart(8,'0')))
    assert.equal(output('KernelSymbols').trim(), 'Kernel symbols unavailable')
    const context = output('FaultContext')
    if (options.code===0x133 || options.code===0x9f) {
      assert.equal(context,'')
      continue
    }
    if (options.noOwner) assert.match(context,/Mapping=missing/)
    else assert.match(context,/^Image=ExampleIO\.sys\+0x3420$/m)
    const missing = options.withoutContext || options.withPage
    if (options.code===0x3b) assert.doesNotMatch(context,/ExceptionRecord=/)
    else assert.ok(context.includes('ExceptionRecord=' + (missing?'missing':'match')))
    assert.ok(context.includes('ContextIP=' + (missing?'missing':options.conflict?'mismatch':'match')))
    if (options.withPage) assert.match(context,/^Mnemonic=int(?:3)?$/im)
    else assert.doesNotMatch(context,/Mnemonic=/)
  }
  console.log('DbgEng · 合成 x64 转储的映像、指令、缺页、冲突、上下文和无指令地址场景已验证，原文件未改动。')
} finally {
  await rm(dir, { recursive: true, force: true, maxRetries: 3 })
}
