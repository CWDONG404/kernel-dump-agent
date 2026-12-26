import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import test from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import { createExercise } from '../src/main/v2/replay'
import { bugSummary } from '../src/main/v2/reports'

const source = (file: string) => readFile(resolve('scripts', file), 'utf8')
const scannerPath = '../scripts/check-privacy.mjs'
const consentPath = '../scripts/v2-paid-consent'

async function scanner() {
  // 旧版导入模块会直接调用 Git 并读取本机凭据。测试仅加载可独立调用的纯检查入口。
  assert.ok((await source('check-privacy.mjs')).includes('export function checkFile('), '需要可单独验证的候选文件检查')
  return import(scannerPath) as Promise<{
    checkFile: (path: string, bytes: Buffer, key?: string) => string[]
    comparisonKey: (approved: boolean, env?: NodeJS.ProcessEnv) => string | undefined
  }>
}

function chunk(tag: string, data: Buffer = Buffer.alloc(0)) {
  const b = Buffer.alloc(data.length + 12)
  b.writeUInt32BE(data.length, 0)
  b.write(tag, 4, 'ascii')
  data.copy(b, 8)
  b.writeUInt32BE(crc32(b.subarray(4, b.length - 4)), b.length - 4)
  return b
}
function image(extra: Buffer = Buffer.alloc(0), width = 2, pixels = Buffer.alloc(7), tail = Buffer.alloc(0)) {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(1, 4)
  header[8] = 8
  header[9] = 2
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), extra,
    chunk('IDAT', Buffer.concat([deflateSync(pixels), tail])), chunk('IEND')])
}

test('实际产品的报告、模型设置和驱动文件名同时受 Git 忽略和候选文件检查约束', async () => {
  const ignore = (await readFile('.gitignore', 'utf8')).split(/\r?\n/)
  for (const rule of ['KDA-*-report*.html', 'model-profile-v2.json*', '*.sys']) assert.ok(ignore.includes(rule), rule)
  const { checkFile } = await scanner()
  for (const path of ['KDA-2026-12-26-report.html', 'dir/KDA-2026-12-26-report (1).html',
    'dir/model-profile-v2.json', 'model-profile-v2.json.old', 'internal.sys', 'dir/PRIVATE.SYS',
    'symbols/ntoskrnl.exe', 'kernel-report-fake.html', 'sample.dmp', 'private.pdb']) {
    assert.ok(checkFile(path, Buffer.from('fixture')).length, path)
  }
  const html = Buffer.from('<!doctype html><html lang="zh-CN"><title>内核崩溃调查报告</title><main>Kernel Dump Agent</main></html>')
  assert.ok(checkFile('renamed.html', html).length)
  assert.ok(checkFile('renamed.txt', html).length)
  assert.deepEqual(checkFile('src/renderer/v2/index.html', Buffer.from('<!doctype html><title>Kernel Dump Agent V2</title>')), [])
})

test('只放行直接位于 docs/images 的受控截图，拒绝附加信息、错误块、伪装文件和超限数据', async () => {
  const { checkFile } = await scanner()
  const name = 'docs/images/v2-first-case.png'
  const png = image()
  assert.deepEqual(checkFile(name, png), [])
  assert.deepEqual(checkFile('docs/images/evidence.png', png), [])
  for (const path of ['v2-first-case.png', 'docs/images/sub/v2-x.png', 'docs/images/v2-../case.png',
    'docs/images/v2-case.profile.png', 'docs/images/v2-截图.png', 'docs/images/v2-.png', 'docs/images/v2-X.png']) {
    assert.ok(checkFile(path, png).length, path)
  }
  for (const kind of ['tEXt', 'zTXt', 'iTXt', 'eXIf', 'iCCP', 'tIME', 'pHYs', 'acTL', 'vPAg']) {
    assert.ok(checkFile(name, image(chunk(kind, Buffer.from('metadata')))).length, kind)
  }
  const badCrc = Buffer.from(png)
  badCrc[31] = badCrc[31]! ^ 1
  for (const data of [badCrc, Buffer.from('not an image'), png.subarray(0, -12), Buffer.concat([png, Buffer.from('tail')]),
    image(undefined, 100_000), image(undefined, 0), image(undefined, 2, Buffer.alloc(1)),
    image(undefined, 2, Buffer.from([7, 1, 2, 3, 4, 5, 6])), image(undefined, 2, undefined, Buffer.from('tail')),
    Buffer.alloc(3 * 1024 * 1024 + 1)]) assert.ok(checkFile(name, data).length)
})

test('隐私检查默认不取模型凭据，显式本地比对也不在错误中输出值', async () => {
  const { comparisonKey, checkFile } = await scanner()
  let reads = 0
  const privateMarker = 'opaque-test-value'
  const env = { get KIMI_API_KEY() { reads++; return privateMarker } }
  assert.equal(comparisonKey(false, env), undefined)
  assert.equal(reads, 0)
  const key = comparisonKey(true, env)
  assert.equal(reads, 1)
  assert.equal(key, privateMarker)
  const issues = checkFile('any.ts', Buffer.from(privateMarker), key)
  assert.ok(issues.length)
  assert.ok(!issues.join().includes(privateMarker))
  assert.throws(() => comparisonKey(true, {}))
})

test('更名的模型设置和 CLI 实读调查不能作为普通文本提交，合成回放仍可复现', async () => {
  const { checkFile } = await scanner()
  const config = { version: 1, profile: { baseUrl: 'http://localhost', model: 'demo' }, nonce: 'example', encryptedKey: null }
  const report = { source: '本机 DbgEng', status: ['ready'] }
  for (const value of [config, { ...report, findings: [] }, { ...report, samples: [] }]) {
    assert.ok(checkFile('notes.txt', Buffer.from('\ufeff' + JSON.stringify(value))).length)
  }
  assert.deepEqual(checkFile('notes.txt', Buffer.from(JSON.stringify({ ...report, source: '合成回放', samples: [] }))), [])
  assert.deepEqual(checkFile('file.json', Buffer.from(JSON.stringify({ profile: 'local' }))), [])
})

test('npm 横幅、多个 JSON 和残缺输出不会绕过实读记录识别，合成回放与普通说明仍允许', async () => {
  const { checkFile } = await scanner()
  const banner = '\r\n> kernel-dump-agent@2.0.0-beta.1 analyze\r\n> node --import tsx scripts/v2-analyze.ts demo.dmp\r\n\r\n'
  for (const kind of ['findings', 'samples']) {
    const record = { source: '本机 DbgEng', status: ['ready'], [kind]: [{ name: 'ExampleIO.sys' }] }
    const body = JSON.stringify(record, null, 2)
    const compact = JSON.stringify(record)
    for (const text of [banner + body, body + '\n' + body, compact + '\r\n' + compact, banner + body.slice(0, -8),
      '检查日志\n' + body + '\n附记', '\ufeff' + banner + compact, banner + JSON.stringify([record])]) {
      assert.ok(checkFile('copy.txt', Buffer.from(text)).some(message => message.includes('命令行调查记录')))
    }
    const demo = JSON.stringify({ ...record, source: '合成回放' }, null, 2)
    assert.deepEqual(checkFile('notes.txt', Buffer.from(banner + demo + '\n' + demo)), [])
  }
  assert.deepEqual(checkFile('notes.txt', Buffer.from('本机 DbgEng 导出字段说明 status、samples、findings。')), [])
})

test('真实打印器生成的缺陷摘要，改名或粘贴在其他说明里仍需拦截', async () => {
  const { checkFile } = await scanner()
  const file = createExercise('counterexample')
  for (const options of [{}, { names: true, versions: true, notes: true }]) {
    const body = bugSummary(file, options)
    for (const text of [body, '\ufeff' + body, '说明\r\n' + body + '\r\n结束', '> ' + body.replaceAll('\n', '\r\n> ')]) {
      assert.ok(checkFile('issue.md', Buffer.from(text)).some(message => message.includes('调查摘要')))
    }
  }
  assert.deepEqual(checkFile('doc.md', Buffer.from('内核崩溃调查 · 摘要可以隐藏系统与模块版本和复测原文。')), [])
})

test('V1 付费联调三种入口在精确授权前不会读取密钥，非法模式或多余开关一律拒绝', async () => {
  for (const name of ['test-live.ts', 'test-joint-live.ts', 'test-power-live.mjs']) {
    const code = await source(name)
    assert.ok(code.includes('paidConsent('), name)
    assert.doesNotMatch(code, /process\.env|KIMI_API_KEY/)
  }
  const { paidConsent } = await import(consentPath) as {
    paidConsent: (kind: string, args: string[], read: () => string) => { scenario?: string; summary: boolean; key: string }
  }
  for (const [kind, scenario] of [['review', 'power'], ['review', 'watchdog'], ['joint', 'service'],
    ['joint', 'watchdog'], ['power', '']] as const) {
    let reads = 0
    const read = () => { reads++; return ['sk', 'kimi', 'test'].join('-') }
    const args = scenario ? [scenario] : []
    for (const invalid of [[], args, [...args, '--summary'], [...args, '--allow-paid=true'],
      [...args, '--allow-paid', '--allow-paid'], [...args, '--allow-paid', 'other.dmp'],
      [...args, '--allow-paid', '--summary', '--summary']]) assert.throws(() => paidConsent(kind, invalid, read))
    if (kind !== 'review') assert.throws(() => paidConsent(kind, [...args, '--allow-paid', '--summary'], read))
    assert.equal(reads, 0)
    const result = paidConsent(kind, [...args, '--allow-paid'], read)
    assert.equal(reads, 1)
    assert.equal(result.scenario, scenario || undefined)
    assert.equal(result.summary, false)
    if (kind === 'review') assert.equal(paidConsent(kind, [...args, '--allow-paid', '--summary'], read).summary, true)
  }
})

test('辅助脚本不枚举全环境，旧安装包凭据检查也需要单独许可', async () => {
  for (const name of ['smoke-ui.mjs', 'smoke-native.mjs', 'test-symbols.mjs', 'check-package.mjs']) {
    const code = await source(name)
    assert.ok(!/\.\.\.process\.env|Object\.entries\(process\.env\)|KIMI_API_KEY/.test(code), name)
    if (name === 'check-package.mjs') assert.ok(code.includes('--compare-kimi-key'))
  }
})

// 只运行内置演练或无效参数，独立环境不接收任何真实凭据。
function analyze(...args: string[]) {
  const env: NodeJS.ProcessEnv = {}
  for (const name of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP']) if (process.env[name]) env[name] = process.env[name]
  const result = spawnSync(process.execPath, ['--import', 'tsx', resolve('scripts/v2-analyze.ts'), ...args], {
    env, encoding: 'utf8', timeout: 20000, windowsHide: true
  })
  if (result.error) throw result.error
  return result
}

test('分析 CLI 默认脱敏，原始判断需要专门开关。错误不显示文件名、执行路径或调用栈', () => {
  const normal = analyze('--demo')
  assert.equal(normal.status, 0)
  assert.ok(!/AsterFlt|OrbitBus|ntoskrnl|0xffff|2\.4\.8\.0|26100|KDA-[A-F0-9]{12}/i.test(normal.stdout))
  assert.match(normal.stderr, /脱敏/)
  assert.ok(JSON.parse(normal.stdout).source)
  const local = analyze('--demo', '--include-local-details')
  assert.equal(local.status, 0)
  assert.match(local.stderr, /敏感/)
  assert.match(local.stdout, /AsterFlt/)
  const marker = 'PRIVATE_TEST_FILE'
  for (const args of [['--demo', '--include-local-details', '--include-local-details'],
    ['--demo', marker + '.dmp'], ['--unknown', marker + '.dmp'], [marker + '.txt']]) {
    const invalid = analyze(...args)
    assert.notEqual(invalid.status, 0)
    assert.ok(!invalid.stderr.includes(marker))
    assert.ok(!invalid.stderr.includes('v2-analyze.ts:'))
    assert.equal(invalid.stdout, '')
  }
})
