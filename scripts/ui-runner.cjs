// 只运行当前项目的编译产物。隔离历史、凭据、对话框和网络，不向发布包注入测试入口。
const { app, dialog, session } = require('electron')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { join, resolve, basename } = require('node:path')
const { mkdirSync, existsSync, writeFileSync, readFileSync } = require('node:fs')
const { pathToFileURL } = require('node:url')
const { setTimeout: pause } = require('node:timers/promises')

const temp = process.env.KDA_FIXTURE
assert.ok(temp && /^kda-ui-/.test(basename(temp)) && temp === process.env.LOCALAPPDATA && temp === process.env.APPDATA)
assert.ok(!existsSync(join(temp, 'KernelDumpAgent')))
const output = resolve('release/verification')
const profile = join(temp, 'profile')
mkdirSync(profile)
app.setPath('userData', profile)
app.setPath('sessionData', profile)
const archive = process.env.KDA_ARCHIVE === '1'
app.setAppPath(archive ? resolve('release/win-unpacked') : resolve('.'))
const entry = archive ? 'release/win-unpacked/resources/app.asar/out/main/index.js' : 'out/main/index.js'
const blocked = []
const errors = []
const fakeKey = randomUUID()
const reviews = []
let modelQueries = 0
globalThis.fetch = async (url, options) => {
  assert.equal(options?.headers?.Authorization, 'Bearer ' + fakeKey)
  assert.equal(options?.redirect, 'error')
  if (url === 'https://api.moonshot.cn/v1/models') {
    modelQueries++
    return Response.json({ data: [{ id: 'kimi-k3' }] })
  }
  assert.equal(url, 'https://api.moonshot.cn/v1/chat/completions')
  assert.equal(options.method, 'POST')
  reviews.push(options.body)
  const result = {
    summary: '测试服务复核成功', rootCause: {
      title: '需要复核设备栈', explanation: '仅引用已发送的证据。',
      confidence: 'high', evidenceIds: ['ev-001']
    },
    hypotheses: [], contributingFactors: [], remediation: [], uncertainties: []
  }
  return Response.json({ choices: [{ message: { content: JSON.stringify(result) } }] })
}
const invalidDump = join(temp, 'invalid.dmp')
writeFileSync(invalidDump, 'PAGE-INVALID')
dialog.showSaveDialog = async options => ({ canceled: false, filePath: join(output, basename(options.defaultPath)) })
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [invalidDump] })
const finish = (error) => {
  if (error) console.error(error.stack ?? error.message)
  app.exit(error ? 1 : 0)
}
const timeout = setTimeout(() => finish(new Error('界面测试超时')), 65_000)
app.on('browser-window-created', (_event, win) => {
  win.show = () => {}
  win.setContentSize(1440, 900)
  win.webContents.setBackgroundThrottling(false)
  win.webContents.on('did-fail-load', (_event, code) => errors.push('load ' + code))
  win.webContents.on('console-message', details => {
    if (details.level === 'error') {
      errors.push(details.message.slice(0, 240))
      console.error(errors.at(-1))
    }
  })
  win.webContents.once('did-finish-load', () => check(win).then(() => { clearTimeout(timeout); finish() }, finish))
})
app.whenReady().then(() => {
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (details, callback) => {
    blocked.push(details.resourceType)
    callback({ cancel: true })
  })
  return import(pathToFileURL(resolve(entry)).href)
}).catch(finish)

async function check(win) {
  const view = win.webContents
  const js = code => view.executeJavaScript(code, true)
  const find = selector => 'document.querySelector(' + JSON.stringify(selector) + ')'
  const until = async condition => {
    const end = Date.now() + 6000
    while (Date.now() < end) {
      if (await js('Boolean(' + condition + ')')) return
      await pause(65)
    }
    throw new Error('等待失败 ' + condition)
  }
  async function click(selector) {
    await until(find(selector) + ' && !' + find(selector) + '.disabled')
    await js(find(selector) + '.click()')
    await pause(85)
  }
  async function shot(name) {
    await pause(260)
    const bounds = await js(`(() => {
      const rect = document.querySelector('dialog') || document.documentElement
      return { width: rect.scrollWidth - rect.clientWidth, height: rect.scrollHeight - rect.clientHeight,
        doc: document.documentElement.scrollWidth - innerWidth, view: [innerWidth,innerHeight] }
    })()`)
    assert.ok(bounds.width <= 1 && bounds.height <= 1 && bounds.doc <= 1, name + ' 视口溢出 ' + JSON.stringify(bounds))
    // 隐藏窗口可能保留上一帧，先唤醒合成器，再等绘制结束后取画面。
    const capture = async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await win.capturePage(undefined, { stayHidden: true, stayAwake: true })
        } catch (error) {
          // 软件合成器在窗口刚创建或调整尺寸时偶尔尚未分配表面。仅重试截图。
          if (error.message !== 'UnknownVizError' || attempt >= 3) throw error
          view.invalidate()
          await pause(150 * (attempt + 1))
        }
      }
    }
    await capture()
    view.invalidate()
    await pause(180)
    const image = await capture()
    assert.ok(!image.isEmpty())
    writeFileSync(join(output, name + '.png'), image.toPNG())
    console.log('验证画面', name, ...bounds.view, image.getSize().width)
  }
  await until(find('[data-action="settings"]') + ' && !' + find('[data-action="settings"]') + '.disabled')
  assert.equal(await js('typeof require'), 'undefined')
  assert.equal(await js('typeof process'), 'undefined')
  assert.deepEqual(await js('window.kernelDump.listSessions()'), [])
  assert.equal(await js('(async () => (await window.kernelDump.getSettings()).symbolServerEnabled)()'), false)
  await shot('welcome')
  await click('[data-action="welcome-demo"]')
  await until(find('.finding-name'))
  assert.ok(await js("document.body.innerText.includes('samplebus.sys')"))
  assert.ok(await js("document.body.innerText.includes('0x9F')"))
  await shot('overview')
  await click('[data-ref="ev-006"]')
  await until("document.querySelector('.terminal').innerText.includes('Pending')")
  assert.ok(!await js("document.body.innerText.includes('ffffa104')"))
  await click('[data-action="raw"]')
  assert.ok(await js("document.querySelector('.terminal').innerText.includes('ffffa104')"))
  await click('[data-action="raw"]')
  await click('[data-tab="evidence"]')
  await until(find('.all-evidence'))
  assert.equal(await js("document.querySelectorAll('[data-evidence]').length"), 7)
  await shot('evidence')
  await js(`(() => {
    const field = document.querySelector('[aria-label="搜索证据"]')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(field,'poaction')
    field.dispatchEvent(new Event('input', {bubbles:true}))
  })()`)
  await until("document.querySelectorAll('[data-evidence]').length === 1")
  await click('[data-tab="activity"]')
  await click('.event .link')
  await until(find('.all-evidence'))
  await click('[data-tab="overview"]')
  await click('[data-action="review"]')
  await until(find('.preview article'))
  assert.equal(await js(find('[data-action="send"]') + '.disabled'), true)
  await shot('review')
  await click('[data-select="ev-005"]')
  await click('[data-action="request"]')
  await until(find('[data-request]'))
  const payload = await js(find('[data-request]') + '.textContent')
  assert.doesNotMatch(payload, /ev-005|ffffa104|resume-0x9f|Authorization/)
  assert.match(payload, /ev-001/)
  await click('dialog .icon')
  for (const format of ['html','json']) {
    await click('[data-action="export"]')
    await click('[data-export="' + format + '"]')
    const exported = readFileSync(join(output, 'kernel-report-0x9f.' + format), 'utf8')
    assert.doesNotMatch(exported, /ffffa104|resume-0x9f/)
    assert.ok(exported.includes('samplebus.sys'))
    assert.ok(format === 'html' ? exported.includes('合成示例') : JSON.parse(exported).synthetic)
    if (await js('!!document.querySelector(".toast .icon")')) await click('.toast .icon')
  }
  assert.deepEqual(await js('window.kernelDump.listSessions()'), [])
  await click('[data-action="settings"]')
  await shot('settings')
  await click('dialog input[type=checkbox]')
  await click('[data-action="save-settings"]')
  assert.equal(await js('(async () => (await window.kernelDump.getSettings()).symbolServerEnabled)()'), true)
  await click('[data-action="settings"]')
  await click('dialog input[type=checkbox]')
  await click('[data-action="save-settings"]')
  win.setContentSize(900,620)
  await pause(160)
  await shot('compact')
  await click('.menu')
  await click('[data-action="settings"]')
  await shot('compact-settings')
  await click('dialog .icon')
  await click('[data-action="review"]')
  await shot('compact-review')
  await click('dialog .icon')
  win.setContentSize(1440,900)
  await pause(140)
  await click('.open-dump')
  await until("document.querySelector('.session-state')?.innerText.includes('分析失败')")
  assert.equal(await js('!!document.querySelector(".finding")'), false)
  await click('[aria-label="删除历史记录"]')
  await click('[data-action="delete"]')
  await until(find('.welcome'))
  assert.ok(existsSync(invalidDump))
  assert.deepEqual(await js('window.kernelDump.listSessions()'), [])
  // 使用一次性数据和进程内响应替身，模拟有本地报告的普通会话。
  assert.equal(reviews.length, 0)
  assert.equal(modelQueries, 0)
  assert.equal(blocked.length, 0)
  const repeat = Math.max(1, Math.min(30, Math.floor(Number(process.env.KDA_TEST_ROUNDS)) || 3))
  for (let round = 0; round < repeat; round++) {
    const id = randomUUID()
    const seed = await js('window.kernelDump.getExample()')
    seed.id = seed.report.sessionId = id
    seed.state = 'awaiting_cloud_consent'
    seed.dump.fileName = 'fixture.dmp'
    delete seed.report.synthetic
    seed.events = []
    const dir = join(temp, 'KernelDumpAgent', 'sessions', id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'session.json'), JSON.stringify(seed))
    const call = (name, ...args) => js('window.kernelDump.' + name + '(...' + JSON.stringify(args) + ')')
    const provider = 'kimi-open-cn'
    const choices = await call('saveProviderKey', provider, fakeKey)
    assert.ok(!JSON.stringify(choices).includes(fakeKey))
    assert.ok(!readFileSync(join(profile, 'credentials.json'), 'utf8').includes(fakeKey))
    assert.ok((await call('testProvider', provider)).ok)
    assert.equal(modelQueries, round + 1)
    await call('declineCloudAnalysis', id)
    await until(find('.history-item'))
    await click('.history-item')
    await click('[data-action="review"]')
    await until(find('.preview article'))
    await click('[data-select="ev-005"]')
    await click('[data-action="request"]')
    await until(find('[data-request]'))
    const shown = JSON.parse(await js(find('[data-request]') + '.textContent'))
    assert.equal(reviews.length, round)
    await click('[data-action="send"]')
    try {
      await until("document.body.innerText.includes('测试服务复核成功')")
    } catch (error) {
      const record = await call('getSession', id)
      const info = await js(`({
        screen: document.querySelector('.session-state')?.textContent,
        dialog: document.querySelector('dialog .warning')?.textContent,
        error: document.querySelector('.toast.error')?.textContent
      })`)
      console.error('模拟复核失败', { round, posts: reviews.length, state: record?.state,
        source: record?.report?.source, eventTypes: record?.events.map(item => item.type), ...info })
      throw error
    }
    assert.equal(reviews.length, round + 1)
    assert.equal(reviews[round], JSON.stringify(shown))
    assert.doesNotMatch(reviews[round], /ev-005|fixture\.dmp/)
    assert.equal((await call('getSession', id)).report.rootCause.confidence, 'medium')
    await click('[aria-label="删除历史记录"]')
    await click('[data-action="delete"]')
    await until(find('.welcome'))
    const cleared = await call('deleteProviderKey', provider)
    assert.ok(cleared.every(p => !p.configured))
    assert.deepEqual(await js('window.kernelDump.listSessions()'), [])
  }
  console.log('模拟复核次数', repeat)
  assert.deepEqual(errors, [])
  assert.deepEqual(blocked, [])
  console.log('界面回归通过 · 真实 IPC、示例、证据、复核预览、导出、设置、异常转储、删除记录、密钥加解密、模拟复核 · 页面零联网请求')
}
