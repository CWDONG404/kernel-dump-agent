// Windows x64，先完成 npm run build。--archive 只启动 v2-verify-installer 已核对的安装器载荷。
// 不联网取依赖。--public-cache 强制检查离线公开文件，--without-public-cache 模拟没有该缓存的机器。
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fixtureDump } from './fixture-dump.mjs'
import { buildExample, dumpWithImage, powerFixture } from './v2-native-fixture.mjs'
import { createDesktopModel, createDesktopRun, disposeDesktopRun, launchDesktop } from './v2-desktop-driver.mjs'

const project = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..'))
const zip = process.argv.includes('--zip')
const archive = process.argv.includes('--archive') || zip
const packageName = 'Microsoft.Debugging.Platform.DbgEng.20260319.1511.0.nupkg'
const packageHash = '875678516F9CEED4A1C8B9B106D165106FCAA38723AD7C584C47B95B231600DE'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const marker = 'SYNTHETIC_ONLY_' + randomUUID()

function verified(path, hash) {
  assert.ok(lstatSync(path).isFile() && realpathSync.native(path).toLowerCase() === path.toLowerCase())
  const bytes = readFileSync(path)
  assert.equal(sha(bytes).toUpperCase(), hash)
  return bytes
}
function fixtures(root) {
  // 旧版离线测试按 ntkrnlmp.exe 保存了同一映像。只复制散列完全相同的两份文件，
  // 按合成转储中的模块名放置，无须向 DbgEng 提供整个外部缓存。
  const sources = [join(project, '.tmp', 'v2-public-22621'), join(project, '.tmp', 'public-check', 'cache')]
  const assets = [
    ['ntoskrnl.exe', 'C90790D61047000', '945B23DBE1C67BB89DD9ED1428D1779D31857C92803696642DE5BB921C0CC9F8'],
    ['ntkrnlmp.pdb', 'EE6818EBC82F1F08BA8EBB2FD12196C01', '5B55C36B3BB0E17C6B710636EF8B4C8EC315CAF3588FD8BBA65AC93BB59D23E3']
  ].map(([name, id, hash]) => {
    const alt = name === 'ntoskrnl.exe' ? 'ntkrnlmp.exe' : name
    const path = [join(sources[0], name, id, name), join(sources[1], alt, id, alt)].find(existsSync)
    return { name, id, path, hash }
  })
  let cache
  if (!process.argv.includes('--without-public-cache') && assets.every(a => a.path)) {
    cache = join(root, 'offline-cache')
    for (const { name, id, path, hash } of assets) {
      const target = join(cache, name, id)
      mkdirSync(target, { recursive: true })
      writeFileSync(join(target, name), verified(path, hash), { flag: 'wx' })
    }
  } else {
    assert.ok(!process.argv.includes('--public-cache'), '未找到本地 22621.382 的 PE 和 PDB，未发起下载')
  }
  const example = buildExample(root)
  const inputs = [fixtureDump(), powerFixture(), dumpWithImage(example)].map((bytes, i) => {
    const path = join(root, '合成样本 ' + i + '.dmp')
    writeFileSync(path, bytes, { flag: 'wx' })
    return { path, hash: sha(bytes) }
  })
  return { inputs, cache, pdb: join(example.dir, 'ExampleIO.pdb') }
}

async function ok(d, request) {
  const result = await d.send(request)
  assert.ok(result.ok, request.op + ' · ' + result.detail)
  return result
}
async function consent(d, request, kind, respond) {
  const operation = d.send(request)
  const { preview } = await Promise.race([
    d.waitForState(s => !!s.preview),
    operation.then(result => { throw Error('缺少授权预览 ' + kind + ' · ' + result.detail) })
  ])
  assert.equal(preview.kind, kind)
  await respond(preview)
  const result = await operation
  assert.ok(result.ok, request.op + ' · ' + result.detail)
  assert.ok(!(await d.snapshot()).preview)
  return preview
}
const decide = (d, preview, allow) => ok(d, { op: 'consent', id: preview.id, allow })

async function enhance(d, root) {
  await ok(d, { op: 'license' })
  assert.match((await d.dialogs()).at(-1).path, /LICENSE-Microsoft-Windows-SDK\.rtf$/)
  if (!archive) {
    assert.ok((await d.snapshot()).dia, '开发构建应包含已核验的 DIA')
    console.log('开发版已包含 DIA，独立安装由 --archive 验收')
    return
  }
  assert.equal((await d.snapshot()).dia, false, '交付载荷不应捆绑 DIA')
  const nupkg = join(project, '.native-cache', packageName)
  verified(nupkg, packageHash)
  const install = { op: 'enhance', source: 'file' }
  for (const allow of [false, true]) {
    await d.queueOpen([nupkg])
    await consent(d, install, 'enhancement', async preview => {
      const scope = JSON.parse(preview.payload)
      assert.equal(scope.sha256, packageHash)
      assert.equal(scope.bytes, lstatSync(nupkg).size)
      assert.match(preview.destination, /本地/)
      assert.match(preview.detail, /许可/)
      await decide(d, preview, allow)
    })
    assert.equal((await d.snapshot()).dia, allow)
  }
  const base = join(root, 'data', 'debugger-enhancement')
  const dirs = readdirSync(base)
  assert.equal(dirs.length, 1)
  const installed = join(base, dirs[0])
  verified(join(installed, packageName), packageHash)
  verified(join(installed, 'msdia140.dll'), '3499CF0BF1EE71EE04C197C9376FA8438964B557FC172A861572CAE21ABACD36')
  assert.ok(!existsSync(join(installed, 'symsrv.dll')))
  console.log('实际安装载荷 · 拒绝后无增强，批准后仅向隔离数据目录安装官方离线组件')
}

async function collect(d, root, { inputs, cache, pdb }) {
  const invalid = join(root, '无效.dmp')
  writeFileSync(invalid, Buffer.alloc(64), { flag: 'wx' })
  await d.queueOpen([invalid])
  assert.ok(!(await d.send({ op: 'pick', append: false })).ok)
  assert.equal((await d.snapshot()).history.length, 0)
  await d.queueOpen([inputs[0].path])
  await ok(d, { op: 'pick', append: false })
  const { file } = await d.snapshot()
  assert.equal(file.samples.length, 1)
  assert.equal(file.samples[0].fault?.value.module, 'ExampleIO.sys', file.samples[0].error)
  assert.equal(file.judgments.at(-1).findings[0].level, 'direct')
  await d.queueOpen(inputs.slice(1).map(input => input.path))
  await ok(d, { op: 'pick', append: true })
  const loaded = (await d.snapshot()).file
  assert.equal(loaded.id, file.id)
  assert.deepEqual(loaded.samples.map(s => s.file.sha256), inputs.map(i => i.hash))
  assert.ok(loaded.samples.every(s => s.moduleCoverage === 'complete'))
  assert.equal(loaded.samples[1].power.value.subtype, 3)
  assert.equal(loaded.samples[1].power.value.layers.length, 0)
  await d.queueOpen([inputs[0].path])
  assert.ok(!(await d.send({ op: 'pick', append: true })).ok)
  await ok(d, { op: 'dismiss' })
  await consent(d, { op: 'download', sample: 'B' }, 'image', async preview => {
    assert.doesNotMatch(preview.payload, /ExampleIO|合成样本|\.dmp|[a-z]:\\/i)
    assert.match(preview.payload, /ntoskrnl\.exe/i)
    await decide(d, preview, false)
  })
  assert.ok(!(await d.snapshot()).file.evidence.some(e => e.op === 'symbol-consent'))
  await enhance(d, root)
  if (cache) {
    await d.queueOpen([cache])
    await ok(d, { op: 'addRoot', sample: 'B' })
    const s = (await d.snapshot()).file.samples[1]
    const nt = s.modules.find(m => m.id === 'm0')
    assert.equal(nt.symbolState, 'matched', s.error ?? nt.reason)
    assert.equal(nt.actualPdbGuid, nt.pdbGuid)
    assert.equal(nt.actualPdbAge, 1)
    assert.equal(nt.actualPdbInfoAge, 5)
    assert.equal(nt.hasTypes, true)
    assert.equal(s.power.value.layers.find(l => l.current)?.module, 'ExampleIO.sys')
    await ok(d, { op: 'tool', action: { sample: 'B', op: 'lookup', kind: 'field',
      moduleId: 'm0', name: '_IRP', field: 'Tail.Overlay.CurrentStackLocation' } })
    assert.equal((await d.snapshot()).file.samples[1].lookups.at(-1).value.offset, 0xb8)
    console.log('离线公开缓存 · 22621.382 映像、实际 PDB、IRP 活动设备和字段偏移已核验')
  } else console.log('本次未使用公开缓存，已跳过 22621.382 专项，未联网')
  const renamed = join(root, 'Renamed.pdb')
  writeFileSync(renamed, readFileSync(pdb), { flag: 'wx' })
  await d.queueOpen([renamed])
  const refused = await d.send({ op: 'addPdb', sample: 'C' })
  assert.equal(refused.ok, false)
  assert.equal(refused.coverage, 'failed')
  const unchanged = (await d.snapshot()).file.samples[2]
  assert.deepEqual(unchanged.roots, loaded.samples[2].roots)
  assert.equal(unchanged.epoch, loaded.samples[2].epoch)
  await d.queueOpen([pdb])
  const selected = await ok(d, { op: 'addPdb', sample: 'C' })
  assert.equal(selected.coverage, 'complete')
  const c = (await d.snapshot()).file.samples[2]
  assert.equal(c.modules[1].symbolState, 'matched', c.error ?? c.modules[1].reason)
  assert.ok(c.symbols.some(r => r.status.includes('标识一致')))
  const adoption = JSON.parse(await d.raw(file.id, selected.ref))
  assert.equal(adoption.checks[0].status, 'selected')
  assert.equal(adoption.checks[0].pdbPath.toLowerCase(), pdb.toLowerCase())
  assert.equal(adoption.checks[0].reloadRef, c.moduleRefs[c.modules[1].id])
  console.log('PDB 选择 · 异名未授权目录，原名匹配后已从实际加载路径核实')
  assert.equal((await d.send({ op: 'tool', action: { op: 'threads', sample: 'A', command: 'extra' } })).ok, false)
  await ok(d, { op: 'rename', title: marker })
  const record = await ok(d, { op: 'manual', entry: { sample: 'A', title: '多块原文', text: marker + '甲'.repeat(100_000) } })
  const raw = await d.raw(file.id, record.ref)
  assert.equal(JSON.parse(raw).text, marker + '甲'.repeat(100_000))
  const e = (await d.snapshot()).file.evidence.at(-1)
  assert.equal(e.digest, sha(raw))
  assert.equal(e.bytes, Buffer.byteLength(raw))
  await assert.rejects(d.raw(randomUUID(), record.ref))
  console.log('原生选取和追加 · 三份合成 x64 样本、自有 PDB、跨块原文与案件隔离通过')
  return { id: file.id, ref: record.ref, digest: e.digest }
}

async function cancelNative(d, record) {
  // 按正式进度事件取消。等待请求进入新一代会话，避免依赖某个机器上的固定毫秒延迟。
  const result = await d.page.evaluate(async () => {
    const api = window.kda
    const before = (await api.snapshot()).file.samples[0].epoch
    let cancel
    const unsubscribe = api.subscribe(state => {
      const sample = state.file?.samples[0]
      if (!cancel && state.task && sample?.epoch > before && sample.status === 'opening') {
        cancel = api.send({ op: 'cancel' })
      }
    })
    try {
      const attempt = await api.send({ op: 'retry', sample: 'A' })
      return { attempt, stop: await cancel }
    } finally {
      unsubscribe()
    }
  })
  assert.ok(result.stop?.ok && result.attempt.ok)
  const stopped = await d.snapshot()
  assert.ok(!stopped.task)
  assert.equal(stopped.file.samples[0].status, 'cancelled')
  await ok(d, { op: 'retry', sample: 'A' })
  const s = (await d.snapshot()).file.samples[0]
  assert.equal(s.fault?.value.module, 'ExampleIO.sys', s.error)
  assert.equal(sha(await d.raw(record.id, record.ref)), record.digest)
  console.log('原生取消 · 中断重试后恢复同一份样本，历史原文仍可核对')
}

async function modelFlow(d, mock, id) {
  const profile = mock.profile
  const key = profile.apiKey
  await ok(d, { op: 'configure', profile })
  const settings = await d.settings()
  assert.equal(settings.keyState, 'memory')
  assert.equal(settings.baseUrl, mock.baseUrl)
  assert.ok(!JSON.stringify(settings).includes(key))
  const probe = { op: 'probe' }
  await consent(d, probe, 'probe', p => decide(d, p, false))
  assert.equal(mock.probes.length, 0)
  await consent(d, probe, 'probe', async p => {
    assert.equal(p.destination, mock.baseUrl)
    await decide(d, p, true)
  })
  assert.deepEqual(mock.failures, [])
  assert.equal(mock.probes.length, 3)
  assert.ok((await d.settings()).capabilities?.tools)
  const fields = { question: false, names: false, versions: false }
  const grant = { requests: 6, bytes: 180_000, fields, pause: false }
  const input = { scope: 'B', method: 'model', strategy: 'D3', goal: '请核对关联线程 ' + marker }
  const ask = { op: 'ask', input: { ...input, grant } }
  const cancelled = await consent(d, ask, 'model', async p => {
    assert.ok(!(await d.send({ op: 'consent', id, allow: true })).ok)
    assert.ok(!(await d.send({ op: 'home' })).ok)
    await ok(d, { op: 'cancel' })
    assert.ok(!(await d.send({ op: 'consent', id: p.id, allow: true })).ok)
  })
  assert.match((await d.snapshot()).file.turns.at(-1).stop, /取消/)
  assert.equal(mock.requests.length, 0)
  const preview = await consent(d, ask, 'model', async p => {
    assert.notEqual(p.id, cancelled.id)
    assert.equal(p.destination, mock.baseUrl + '/chat/completions')
    assert.ok(!p.payload.includes(marker) && !p.payload.includes(key))
    await decide(d, p, true)
  })
  assert.deepEqual(mock.failures, [])
  const file = (await d.snapshot()).file
  const turn = file.turns.at(-1)
  assert.equal(turn.calls, 2, turn.stop)
  assert.equal(turn.actions, 1)
  assert.equal(turn.steps.find(s => s.action)?.action.op, 'threads')
  assert.equal(file.sends.length, 2)
  assert.equal(mock.requests.length, 2)
  assert.equal(mock.requests[0].body, preview.payload)
  assert.equal(mock.requests[0].packet.samples[0].threads, undefined)
  assert.equal(mock.requests[1].packet.samples[0].threads.ref, file.samples[1].threads.ref)
  for (const [index, { packet, body }] of mock.requests.entries()) {
    const sent = file.sends[index]
    assert.deepEqual(packet.samples.map(s => s.sample), ['B'])
    assert.equal(packet.source, 'local')
    assert.equal(sent.status, 'completed')
    assert.equal(sent.request.bytes, Buffer.byteLength(body))
    assert.equal(sent.receipt.bodySha256.toLowerCase(), sha(body))
    assert.equal(await d.raw(id, sent.ref), body)
  }
  // 自由文本授权只作用于已明确看过的该轮。拒绝的下一条正文不应送达回环服务。
  const askWithText = { op: 'ask', input: { ...input, goal: '解释当前证据 EXPLICIT_TEXT',
    grant: { ...grant, fields: { ...fields, question: true } } } }
  await consent(d, askWithText, 'model', p => decide(d, p, true))
  assert.match(mock.requests.at(-1).body, /EXPLICIT_TEXT/)
  const next = { op: 'ask', input: { ...input, goal: '新问题 WITHHELD_TEXT' } }
  await consent(d, next, 'model', async p => {
    assert.match(p.payload, /WITHHELD_TEXT/)
    await decide(d, p, false)
  })
  assert.equal(mock.requests.length, 3)
  const held = mock.hold()
  await consent(d, { op: 'ask', input: { ...input, goal: '撤回测试' } }, 'model', async p => {
    await decide(d, p, true)
    const deadline = AbortSignal.timeout(6000)
    await Promise.race([held, once(deadline, 'abort').then(() => { throw Error('未观察到待撤销请求') })])
    await ok(d, { op: 'revoke' })
  })
  const cleared = (await d.snapshot()).file
  assert.ok(!cleared.grant)
  assert.equal(cleared.sends.at(-1).status, 'cancelled')
  assert.match(cleared.turns.at(-1).stop, /取消/)
  await ok(d, next)
  assert.equal((await d.snapshot()).file.turns.at(-1).calls, 0)
  assert.equal(mock.requests.length, 4)
  for (const body of [...mock.probes, ...mock.requests.map(r => r.body)]) {
    assert.ok(!body.includes(marker) && !body.includes(key))
    assert.doesNotMatch(body, /WITHHELD_TEXT|ExampleIO|合成样本|\.dmp|ntoskrnl|0xffff|\b22621\b|\.pdb/i)
  }
  assert.ok(!JSON.stringify(await d.snapshot()).includes(key))
  console.log('真实回环 HTTP · 探测拒绝、单样本范围、动态补查、逐字节回执、新问题拒发和在途撤销通过')
}

async function exportReport(d, root, caseId, key) {
  const out = join(root, '离线报告.html')
  const save = token => ({ op: 'export', caseId, token })
  const old = await d.report(caseId, { names: true })
  const view = await d.report(caseId)
  assert.ok(!(await d.send(save(old.token))).ok)
  assert.ok(!(await d.send({ ...save(view.token), caseId: randomUUID() })).ok)
  await d.queueSave(out)
  await ok(d, save(view.token))
  assert.ok(!(await d.send(save(view.token))).ok)
  const html = readFileSync(out, 'utf8')
  assert.equal(html, view.html)
  assert.match(html, /connect-src 'none'/)
  assert.doesNotMatch(html, /<script\b|(?:src|href)="(?!#)|ExampleIO|\.dmp|0xffff|WITHHELD_TEXT/i)
  assert.ok(!html.includes(marker) && !html.includes(key))
  await d.queueSave(out)
  assert.ok(!(await d.send(save((await d.report(caseId)).token))).ok, '已有报告不得覆盖')
  assert.equal(readFileSync(out, 'utf8'), html)
  const copy = await d.report(caseId)
  const copies = await Promise.all(Array.from({ length: 12 }, () => d.send({ op: 'copy', caseId, token: copy.token })))
  assert.equal(copies.filter(r => r.ok).length, 1)
  assert.equal(await d.copied(), copy.summary)
  return { out, digest: sha(html), stale: (await d.report(caseId)).token }
}

async function reopen(d, { id, ref, digest }, report, inputs) {
  const initial = await d.snapshot()
  assert.equal(initial.file, null)
  assert.equal(initial.history.length, 1)
  assert.equal(initial.history[0].id, id)
  assert.equal(initial.history[0].title, marker)
  assert.equal(initial.locked, 0)
  assert.ok(initial.dia)
  assert.equal((await d.settings()).keyState, 'none')
  assert.equal((await d.settings()).capabilities, null)
  await ok(d, { op: 'open', id })
  assert.equal(sha(await d.raw(id, ref)), digest)
  assert.ok(!(await d.send({ op: 'copy', caseId: id, token: report.stale })).ok)
  const state = (await d.snapshot()).file
  assert.equal(state.sends.length, 4)
  assert.ok(!state.grant)
  assert.equal(state.samples[2].modules[1].symbolState, 'matched')
  const result = await ok(d, { op: 'tool', action: { op: 'module', sample: 'A', moduleId: 'm1' } })
  const module = JSON.parse(await d.raw(id, result.ref)).response.data.modules[0]
  assert.equal(module.name, 'ExampleIO.sys')
  assert.ok((await d.snapshot()).file.evidence.slice(state.evidence.length).some(e => e.op === 'reopen'))
  const reads = await Promise.all(Array.from({ length: 32 }, () => d.raw(id, ref).then(sha)))
  assert.ok(reads.every(h => h === digest))
  await ok(d, { op: 'remove', id })
  assert.equal((await d.snapshot()).history.length, 0)
  await assert.rejects(d.raw(id, ref))
  assert.ok(!(await d.send({ op: 'open', id })).ok)
  assert.equal(sha(readFileSync(report.out)), report.digest)
  for (const input of inputs) assert.equal(sha(readFileSync(input.path)), input.hash)
  console.log('重启恢复 · 临时凭据清除、调试会话重建、32 路原文读取、删除后保留原件和独立报告通过')
}

function checkLocalData(root, key) {
  const data = join(root, 'data')
  assert.ok(existsSync(join(data, 'cases.sqlite')))
  for (const name of readdirSync(data).filter(name => /^(?:cases\.sqlite(?:-wal|-shm)?|.*\.json)$/.test(name))) {
    const bytes = readFileSync(join(data, name))
    for (const text of [marker, key, 'WITHHELD_TEXT', 'ExampleIO.sys']) {
      assert.ok(!bytes.includes(text) && !bytes.includes(Buffer.from(text, 'utf16le')), '本地记录出现不应明文保存的测试内容')
    }
  }
}
async function checkSession(d) {
  assert.deepEqual(d.errors, [])
  for (const entry of await d.dialogs()) {
    if (entry.op === 'license') continue
    assert.ok(entry.queued)
    assert.ok(entry.options.properties.includes('dontAddToRecent'))
  }
}

async function verifySavedSettings(d, mock) {
  const state = await d.snapshot()
  assert.deepEqual(state.history, [], '删除的案件不应在进程重启后恢复')
  assert.equal(state.locked, 0)
  const settings = await d.settings()
  assert.equal(settings.keyState, 'encrypted')
  assert.equal(settings.capabilities, null)
  assert.ok(!JSON.stringify(settings).includes(mock.profile.apiKey))
  await consent(d, { op: 'probe' }, 'probe', p => decide(d, p, true))
  assert.equal(mock.probes.length, 6, '恢复加密凭据后仍要求用户先核准探测')
  const { provider, model, protocol, timeoutMs, baseUrl } = mock.profile
  await ok(d, { op: 'configure', profile: { provider, model, protocol, timeoutMs, baseUrl: baseUrl + '/different' } })
  assert.equal((await d.settings()).keyState, 'none', '修改地址不得沿用之前的合成凭据')
  assert.equal(mock.probes.length, 6)
  console.log('凭据与案件 · 进程重启后可核准使用系统保护的合成凭据，地址变化时移除，已删除案件未重现')
}
async function run() {
  const root = createDesktopRun()
  let d, mock
  try {
    d = await launchDesktop(root)
    const initial = await d.snapshot()
    assert.ok(initial.engine, initial.engineIssue)
    assert.ok(!initial.temporary, '此环境无法使用系统凭据保护，不能验收持久化')
    assert.deepEqual(initial.history, [])
    assert.equal(initial.file, null)
    assert.ok(await d.page.evaluate(() => !window.require && !window.process && !window.ipcRenderer))
    const samples = fixtures(root)
    mock = await createDesktopModel()
    const record = await collect(d, root, samples)
    await cancelNative(d, record)
    await modelFlow(d, mock, record.id)
    const report = await exportReport(d, root, record.id, mock.profile.apiKey)
    checkLocalData(root, mock.profile.apiKey)
    await checkSession(d)
    await d.close()
    checkLocalData(root, mock.profile.apiKey)
    d = await launchDesktop(root)
    await reopen(d, record, report, samples.inputs)
    await ok(d, { op: 'configure', profile: { ...mock.profile, keyMode: 'encrypted' } })
    await checkSession(d)
    await d.close()
    checkLocalData(root, mock.profile.apiKey)
    d = await launchDesktop(root)
    await verifySavedSettings(d, mock)
    await checkSession(d)
    await d.close()
    if (archive) {
      // 只给本脚本隔离安装的可选组件放一个意外文件。基础程序和真实配置始终不改动。
      const base = join(root, 'data', 'debugger-enhancement')
      const folders = readdirSync(base)
      assert.equal(folders.length, 1)
      const dir = join(base, folders[0])
      assert.equal(realpathSync.native(dir).toLowerCase(), dir.toLowerCase())
      const sentinel = join(dir, 'test-only.txt')
      writeFileSync(sentinel, 'synthetic', { flag: 'wx' })
      d = await launchDesktop(root)
      const degraded = await d.snapshot()
      assert.equal(degraded.dia, false)
      assert.equal(degraded.engine, true)
      assert.match(degraded.engineIssue, /已退回基础调试/)
      await d.page.getByText('基础调试 · 增强异常', { exact: true }).click()
      await d.page.getByText(/已退回基础调试/).waitFor()
      assert.equal(await d.page.getByTestId('enhance').count(), 0)
      await d.page.keyboard.press('Escape')
      await d.queueOpen([samples.inputs[0].path])
      await ok(d, { op: 'pick', append: false })
      assert.equal((await d.snapshot()).file.samples[0].fault.value.module, 'ExampleIO.sys')
      assert.equal(readFileSync(sentinel, 'utf8'), 'synthetic')
      await checkSession(d)
      await d.close()
      console.log('异常增强副本未加载、未删除，仍能核实 0x7E 合成现场')
    }
    assert.deepEqual(mock.failures, [])
    assert.equal(mock.requests.length, 4)
    console.log('V2 桌面 IPC 验收完成 · ' + (zip ? '免安装 ZIP 解压目录' : archive ? '已核验的安装器载荷' : '开发构建') + ' · 全部样本均为合成材料')
  } finally {
    mock?.close()
    try { await d?.close() } finally { await disposeDesktopRun(root) }
  }
}
await run()
