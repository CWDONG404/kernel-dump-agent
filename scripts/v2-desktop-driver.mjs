// 本机桌面验收入口。所有业务操作均走正式 preload，主进程仅替换测试不能触碰的桌面外设。
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { _electron } from 'playwright-core'

const project = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..'))
const temporary = join(project, '.tmp')
const runs = new Set()
const running = new Set()

function ordinary(path, directory = false) {
  const info = lstatSync(path)
  assert.ok(directory ? info.isDirectory() : info.isFile(), '验收路径不能是目录联接或文件链接 ' + path)
  assert.equal(realpathSync.native(path).toLowerCase(), path.toLowerCase(), '验收路径被重定向')
  return path
}
function directory(path) {
  if (!existsSync(path)) mkdirSync(path)
  return ordinary(path, true)
}
function checkRun(root) {
  assert.ok(runs.has(root) && dirname(root) === temporary, '仅可使用本进程创建的独立验收目录')
  ordinary(temporary, true)
  ordinary(root, true)
}
export function createDesktopRun(label = 'desktop') {
  assert.match(label, /^[a-z0-9-]{1,24}$/i)
  const root = mkdtempSync(join(directory(temporary), 'v2-' + label + '-'))
  runs.add(root)
  checkRun(root)
  return root
}
export async function disposeDesktopRun(root) {
  checkRun(root)
  assert.ok(!running.has(root), '请先关闭验收进程')
  await rm(root, { recursive: true, maxRetries: 10, retryDelay: 250 })
  runs.delete(root)
}

function json(path) {
  return JSON.parse(readFileSync(ordinary(path), 'utf8'))
}
function archiveExecutable() {
  const base = ordinary(join(temporary, 'installer-check'), true)
  const { payload, receipt } = json(join(base, 'latest.json'))
  const run = dirname(payload)
  assert.equal(dirname(run), base)
  assert.match(basename(run), /^run-[a-zA-Z0-9]{6}$/)
  assert.equal(payload, join(run, 'payload'))
  assert.equal(receipt, join(run, 'receipt.json'))
  ordinary(run, true)
  ordinary(payload, true)
  const audit = json(receipt)
  const pkg = json(join(project, 'package.json'))
  assert.equal(audit.version, pkg.version)
  assert.equal(audit.payload, relative(project, payload))
  const zip = process.argv.includes('--zip')
  const directory = zip ? join(run, '免安装 解压') : payload
  if (zip) {
    assert.ok(audit.zip, '请先用 v2-verify-installer.mjs --zip 制作 ZIP 并逐项核验')
    assert.equal(audit.zip.extracted, relative(project, directory))
    assert.equal(audit.zip.file, 'KernelDumpAgent-' + pkg.version + '-x64.zip')
    ordinary(directory, true)
    const source = ordinary(join(project, 'release', audit.zip.file))
    assert.equal(createHash('sha256').update(readFileSync(source)).digest('hex'), audit.zip.sha256)
  }
  const exe = pkg.build.productName + '.exe'
  assert.equal(basename(exe), exe)
  // 上游 v2-verify-installer 已比较整个载荷，此处再次核对实际启动的程序与 app.asar。
  for (const name of [exe, 'resources/app.asar']) {
    const file = audit.files.find(f => f.name === name)
    assert.ok(file, '验收收据缺少 ' + name)
    const bytes = readFileSync(ordinary(join(directory, name)))
    assert.equal(bytes.length, file.bytes)
    assert.equal(createHash('sha256').update(bytes).digest('hex'), file.sha256)
  }
  return join(directory, exe)
}

function isolatedEnvironment(root) {
  const profile = directory(join(root, 'profile'))
  const temp = directory(join(root, 'temp'))
  const env = {
    USERPROFILE: profile, HOME: profile, APPDATA: directory(join(profile, 'roaming')),
    LOCALAPPDATA: directory(join(profile, 'local')), TEMP: temp, TMP: temp
  }
  for (const name of ['SystemRoot', 'WINDIR', 'SystemDrive', 'ComSpec']) {
    if (process.env[name]) env[name] = process.env[name]
  }
  return env
}

// 在被测进程中运行。没有业务对象、IPC 处理函数或对用户剪贴板的引用。
function mockDesktop({ app, dialog, clipboard, shell }) {
  const state = { open: [], save: [], calls: [], copied: '' }
  globalThis.__kdaPeripherals = state
  function replace(api, name, callback) {
    api[name] = callback
    if (api[name] !== callback) throw Error('无法隔离系统操作 ' + name)
  }
  replace(dialog, 'showOpenDialog', async (_owner, options) => {
    const paths = state.open.shift()
    state.calls.push({ op: 'open', options, queued: !!paths })
    return { canceled: !paths?.length, filePaths: paths ?? [] }
  })
  replace(dialog, 'showSaveDialog', async (_owner, options) => {
    const filePath = state.save.shift()
    state.calls.push({ op: 'save', options, queued: filePath !== undefined })
    return { canceled: !filePath, filePath }
  })
  replace(clipboard, 'writeText', text => { state.copied = text })
  replace(shell, 'showItemInFolder', path => { state.calls.push({ op: 'locate', path }) })
  replace(shell, 'openPath', async path => { state.calls.push({ op: 'license', path }); return '' })
  return { userData: app.getPath('userData'), packaged: app.isPackaged }
}

export async function launchDesktop(root, { archive = process.argv.includes('--archive') || process.argv.includes('--zip'), scale = 1 } = {}) {
  checkRun(root)
  assert.ok(!running.has(root) && Number.isFinite(scale) && scale >= 0.5 && scale <= 4)
  assert.equal(process.platform, 'win32', '桌面验收需要 Windows')
  const profile = directory(join(root, 'data'))
  const executablePath = archive ? archiveExecutable() : undefined
  if (!archive) {
    ordinary(join(project, 'out', 'main', 'index.js'))
    const preload = ordinary(join(project, 'out', 'preload', 'index.cjs'))
    assert.ok(readFileSync(preload, 'utf8').includes('kda:snapshot'), '当前 out 不是 V2，请先执行 npm run build')
  }
  const args = ['--user-data-dir=' + profile, '--disable-gpu', '--disable-background-networking',
    '--disable-component-update', '--force-device-scale-factor=' + scale]
  if (!archive) args.push(project)
  const errors = []
  running.add(root)
  let app, closing
  const close = async () => {
    if (!closing) closing = Promise.resolve(app?.close()).then(() => { running.delete(root) })
    return closing
  }
  try {
    app = await _electron.launch({ executablePath, args, cwd: project, env: isolatedEnvironment(root), timeout: 45_000 })
    const page = await app.firstWindow({ timeout: 45_000 })
    page.on('pageerror', error => errors.push(error.message))
    page.on('crash', () => errors.push('渲染进程崩溃'))
    const host = await app.evaluate(mockDesktop)
    assert.equal(host.userData.toLowerCase(), profile.toLowerCase())
    assert.equal(host.packaged, archive)
    await page.waitForFunction(() => !!window.kda?.snapshot, null, { timeout: 20_000 })
    const snapshot = () => page.evaluate(() => window.kda.snapshot())
    const send = request => page.evaluate(r => window.kda.send(r), request)
    const raw = (caseId, ref) => page.evaluate(([id, r]) => window.kda.raw(id, r), [caseId, ref])
    const report = (caseId, options = {}) => page.evaluate(([id, o]) => window.kda.report(id, o), [caseId, options])
    const settings = () => page.evaluate(() => window.kda.settings())
    const dialogs = () => app.evaluate(() => globalThis.__kdaPeripherals.calls)
    const copied = () => app.evaluate(() => globalThis.__kdaPeripherals.copied)
    const queueOpen = paths => {
      assert.ok(Array.isArray(paths))
      for (const path of paths) {
        assert.ok(path === resolve(path) && (path.startsWith(temporary + sep) ||
          path === join(project, '.native-cache', 'Microsoft.Debugging.Platform.DbgEng.20260319.1511.0.nupkg')))
        ordinary(path, lstatSync(path).isDirectory())
      }
      return app.evaluate((_, p) => { globalThis.__kdaPeripherals.open.push(p) }, paths)
    }
    const queueSave = path => {
      if (path) {
        assert.ok(path === resolve(path) && path.startsWith(root + sep))
        ordinary(dirname(path), true)
      }
      return app.evaluate((_, p) => { globalThis.__kdaPeripherals.save.push(p) }, path)
    }
    const waitForState = async (predicate, timeoutMs = 15_000) => {
      const end = Date.now() + timeoutMs
      do {
        const state = await snapshot()
        if (predicate(state)) return state
        if (state.error && !state.task) throw Error(state.error)
        await wait(35)
      } while (Date.now() < end)
      throw Error('等待桌面状态超时 ' + predicate.toString().slice(0, 150))
    }
    return { app, page, close, snapshot, send, raw, report, settings, dialogs, copied, queueOpen, queueSave, waitForState, errors }
  } catch (error) {
    await close()
    throw error
  }
}

// 此服务仅回答本次进程生成的随机凭据；没有上游、模型、付费请求或通用代理。
export async function createDesktopModel({contradict=false}={}) {
  const key = randomUUID()
  const probes = [], requests = [], failures = []
  let pending, unavailable = false
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.socket.remoteAddress, '127.0.0.1')
      assert.equal(req.method, 'POST')
      assert.equal(req.url, '/v1/chat/completions')
      assert.equal(req.headers.authorization, 'Bearer ' + key)
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = Buffer.concat(chunks).toString('utf8')
      const data = JSON.parse(body)
      const fn = data.tools?.[0]?.function
      let value
      if (data.messages[0].content.includes('Synthetic connection check')) {
        probes.push(body)
        if (unavailable) return res.writeHead(503).end()
        const schema = fn?.parameters ?? data.response_format?.json_schema?.schema
        value = schema ? { check: schema.properties.check.enum[0] } : 'OK'
      } else {
        assert.equal(fn?.name, 'submit_plan')
        const packet = JSON.parse(data.messages[1].content)
        requests.push({ body, packet })
        if (pending) {
          pending.resolve()
          return // 直到被测端主动撤销请求；套件结束时关闭所有连接。
        }
        const sample = packet.samples[0]
        const replay = packet.source === 'synthetic'
        const op = replay ? 'wait' : 'threads'
        const choice = packet.choices.find(c => c.actions.length === 1 && c.actions[0].op === op)
        const checked = packet.samples.filter(s => s.queue && s.queue.state !== 'unknown')
        value = {
          hypothesis: replay ? '各样本的交接可能处在不同阶段。' : '还需要核对关联线程的覆盖范围。',
          test: replay ? '逐个取回本机请求队列记录，与已知交接状态比较。' : '若已有线程观察，停止追加。',
          select: choice && (replay || !sample.threads) ? [choice.id] : [],
          refs: replay && checked.length ? checked.map(s => s.queue.ref) : [sample.threads?.ref ?? sample.ref],
          interpretation: '本机模拟模型仅检查证据覆盖，现有记录仍需进一步核对。'
        }
        if (contradict && replay && checked.length===2 && !choice) {
          value.refs=[checked[0].queue.ref]
          value.interpretation='反例测试。C 请求仍在发送前队列，支持和 B 合查。'
        }
      }
      const message = { role: 'assistant' }
      if (fn) message.tool_calls = [{ type: 'function', function: { name: fn.name, arguments: JSON.stringify(value) } }]
      else message.content = JSON.stringify(value)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ finish_reason: fn ? 'tool_calls' : 'stop', message }] }))
    } catch (error) {
      failures.push(error)
      res.writeHead(400).end()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const baseUrl = 'http://127.0.0.1:' + server.address().port + '/v1'
  return {
    probes, requests, failures, baseUrl,
    profile: { provider: 'lmstudio', baseUrl, model: 'isolated-desktop', protocol: 'chat', timeoutMs: 10_000,
      keyMode: 'memory', apiKey: key },
    disconnect() { unavailable = true },
    hold() { pending = Promise.withResolvers(); return pending.promise },
    close() { server.close(); server.closeAllConnections() }
  }
}
