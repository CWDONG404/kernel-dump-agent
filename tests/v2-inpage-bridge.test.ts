import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { after, before, test } from 'node:test'
import { Engine } from '../src/main/v2/bridge'
import type { NativeFault } from '../src/shared/v2/native'

// 仅注入合成协议帧。真正的 DbgEng 与合成转储由 scripts/v2-inpage.mjs 验证。
const root = resolve('.tmp')
let work: string
before(async () => {
  await mkdir(root, { recursive: true })
  work = await mkdtemp(join(root, 'v2-inpage-bridge-'))
})
after(async () => {
  if (!work) return
  assert.equal(dirname(resolve(work)), root)
  assert.ok(basename(work).startsWith('v2-inpage-bridge-'))
  await rm(work, { recursive: true, force: true, maxRetries: 3 })
})

const ip = '0xfffff80220403420'
const base: NativeFault = {
  ip, mapping: 'unique', moduleId: 'm1',
  exceptionRecord: 'match', exceptionCode: '0xc0000006', exceptionAddress: ip,
  contextIP: 'match', savedIP: ip
}
const available: NativeFault = {
  ...base, access: 'read', accessAddress: '0xffff840000002200', inPageStatus: 'available'
}
const detailed: NativeFault = {
  ...available, inPageStatus: 'verified', detailed: true, ioStatus: '0xc00000b5', ioCategory: 'timeout',
  targetPage: 'captured', targetClass: 'kernel', targetMapping: 'missing'
}
async function receive(data: NativeFault, detail: boolean, complete = true) {
  const response = JSON.stringify({ data, complete, reason: complete ? undefined : '部分证据' })
  const worker = `require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
    const {id,op}=JSON.parse(line)
    console.log(JSON.stringify({id,op,ok:true,elapsedMs:1,output:'',...${response}}))
  })`
  const engine = new Engine({ exe: process.execPath, args: ['-e', worker], scratch: work, timeout: 5000 })
  try {
    const request = { op: 'fault' as const, detail: detail ? 'operation' as const : undefined }
    const reply = await engine.run(request, new AbortController().signal)
    return reply.data
  } finally {
    engine.stop()
  }
}

test('调入协议保留旧版、两阶段与明确的部分证据', async () => {
  for (const [data, detail, complete] of [
    [base, false, true], [available, false, true], [detailed, true, true],
    [{ ...base, inPageStatus: 'missing_parameters' }, false, false],
    [{ ...detailed, targetPage: 'unavailable' }, true, false],
    [{ ...detailed, savedIP: undefined, contextIP: 'missing' }, true, false],
    [{ ...detailed, inPageStatus: 'invalid_status', ioStatus: undefined, ioCategory: undefined }, true, false]
  ] as const) {
    assert.deepEqual(await receive(data, detail, complete), JSON.parse(JSON.stringify(data)))
  }
})

test('调入协议拒绝错阶段、失去来源或类别与原值不符的返回', async () => {
  for (const [data, detail] of [
    [detailed, false], [available, true], [base, true],
    [{ ...available, inPageStatus: undefined }, false],
    [{ ...base, exceptionCode: '0xc0000005', contextIP: 'mismatch', savedIP: '0x0', detailed: true }, true],
    [{ ...available, ioStatus: detailed.ioStatus }, false],
    [{ ...detailed, ioCategory: 'resources' }, true],
    [{ ...detailed, ioStatus: undefined }, true],
    [{ ...detailed, ioStatus: '0xffffffffc00000b5' }, true],
    [{ ...detailed, ioStatus: '0x80000001', ioCategory: 'other' }, true],
    [{ ...detailed, exceptionCode: '0xc0000005' }, true],
    [{ ...detailed, exceptionAddress: '0x1' }, true],
    [{ ...detailed, savedIP: '0x2' }, true],
    [{ ...detailed, contextIP: 'mismatch', savedIP: '0x2' }, true],
    [{ ...detailed, exceptionRecord: 'mismatch' }, true],
    [{ ...detailed, accessAddress: undefined }, true],
    [{ ...detailed, accessStatus: 'verified' }, true],
    [{ ...detailed, targetMapping: undefined }, true],
    [{ ...detailed, inPageStatus: 'invalid_status' }, true]
  ] as const) {
    await assert.rejects(receive(data, detail, false), /无效或不完整/)
  }
})

test('调入协议拒绝将参数不足、记录缺页和无效下层状态包装成完整证据', async () => {
  for (const data of [
    { ...base, inPageStatus: 'missing_parameters' },
    { ...base, inPageStatus: 'unknown_operation' },
    { ...detailed, targetPage: 'unavailable' },
    { ...detailed, contextIP: 'missing', savedIP: undefined },
    { ...detailed, inPageStatus: 'invalid_status', ioStatus: undefined, ioCategory: undefined }
  ] as const) {
    await assert.rejects(receive(data, 'detailed' in data), /无效或不完整/)
  }
})
