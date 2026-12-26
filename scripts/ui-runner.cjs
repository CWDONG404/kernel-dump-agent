// 只运行当前项目的编译产物。隔离历史、凭据、对话框和网络，不向发布包注入测试入口。
const { app, dialog, session } = require('electron')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { join, resolve, basename } = require('node:path')
const { cpSync, mkdirSync, existsSync, writeFileSync, readFileSync } = require('node:fs')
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
// 隔离配置不一定有 Windows 文档目录。每轮导出使用新文件，避免上一轮内容掩盖本次写入失败。
const documents = join(temp, 'Documents')
mkdirSync(documents)
app.setPath('documents', documents)
const saves = []
const archive = process.env.KDA_ARCHIVE === '1'
const packageDir = resolve(process.env.KDA_PACKAGE_PATH || 'release/win-unpacked')
app.setAppPath(archive ? packageDir : resolve('.'))
const entry = archive ? join(packageDir,'resources/app.asar/out/main/index.js') : '.tmp/legacy-out/main/index.js'
const blocked = []
const errors = []
const fakeKey = randomUUID()
const reviews = []
const anonymous=[]
let jointBehavior='normal'
let modelQueries = 0
let behavior = 'normal'
// 父进程丢弃真实凭据，下面只用一次性占位符验证环境变量的识别与禁用。
const envFixture = ['sk', 'kimi', randomUUID()].join('-')
process.env.KIMI_API_KEY = envFixture
globalThis.fetch = async (url, options) => {
  if (url === 'https://api.kimi.com/coding/v1/models') {
    assert.ok(options?.headers?.Authorization === 'Bearer ' + envFixture)
    return Response.json({ data: [{ id: 'k3.1-pro' }] })
  }
  if(url==='https://api.kimi.com/coding/v1/chat/completions'){
    assert.equal(options?.headers?.Authorization,'Bearer '+envFixture)
    assert.doesNotMatch(options.body,/exampleio|fffff|0x3420|\.dmp|\.sys|addr_|fixture|[a-z]:\\\\/i)
    const request=JSON.parse(JSON.parse(options.body).messages[1].content)
    anonymous.push(request)
    if(jointBehavior==='error')return new Response('',{status:503})
    assert.equal(request.facts[0].exception,'0xc0000096')
    assert.equal(request.facts[0].location,'mapped')
    const need=request.round===1 && jointBehavior==='normal'
    if(need)assert.deepEqual(request.available,['check_context'])
    if(request.round===2)assert.equal(request.facts[1].saved_ip,'match')
    const result=need?{action:'check_context',focus:'',insight:'',next:''}:
      {action:'finish',focus:'异常记录和保存的指令指针都命中同一位置，先核对模块版本与运行环境的匹配情况。',insight:'对比同一操作在两个版本下的表现，区分版本回归和偶发状态。',next:'保持设备和系统不变，复测触发操作并记录每个版本的故障次数。'}
    return Response.json({choices:[{message:{content:JSON.stringify(result)}}]})
  }
  assert.ok(options?.headers?.Authorization === 'Bearer ' + fakeKey)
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
  if (behavior === 'failure') return new Response('', { status: 503 })
  const state = JSON.parse(JSON.parse(options.body).messages[1].content)
  const decision = state.finish_only ? { action: 'finish', analysis: result }
    : state.round === 1 ? { action: 'trace_reference', reference: '[ADDR_003]' }
    : { action: 'read_evidence', evidenceIds: ['ev-004'] }
  const payload = state.round ? { decision } : result
  return Response.json({ choices: [{ message: { content: JSON.stringify(payload) } }] })
}
const invalidDump = join(temp, 'invalid.dmp')
let selection=invalidDump
writeFileSync(invalidDump, 'PAGE-INVALID')
dialog.showSaveDialog = async options => {
  const name = basename(options.defaultPath)
  assert.equal(options.defaultPath, join(documents, name))
  const dir = join(documents, String(saves.length + 1))
  mkdirSync(dir)
  const filePath = join(dir, name)
  saves.push(filePath)
  return { canceled: false, filePath }
}
function savedPath(expected, count) {
  assert.equal(saves.length, count, '本次导出没有触发独立的保存操作')
  assert.equal(basename(saves.at(-1)), expected)
  return saves.at(-1)
}
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selection] })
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
    writeFileSync(join(output, name + '-preview.png'), image.resize({width:Math.round(bounds.view[0]*0.84),quality:'best'}).toPNG())
    console.log('验证画面', name, ...bounds.view, image.getSize().width)
  }
  await until(find('[data-action="settings"]') + ' && !' + find('[data-action="settings"]') + '.disabled')
  assert.equal(await js('typeof require'), 'undefined')
  assert.equal(await js('typeof process'), 'undefined')
  assert.deepEqual(await js('window.kernelDump.listSessions()'), [])
  assert.equal(await js('(async () => (await window.kernelDump.getSettings()).symbolServerEnabled)()'), false)
  const call = (name, ...args) => js('window.kernelDump.' + name + '(...' + JSON.stringify(args) + ')')
  const initial = await call('getSettings')
  const envOptions = await call('getProviders')
  assert.equal(initial.selectedProviderId, 'kimi-code')
  assert.equal(envOptions.find(p => p.credentialSource === 'environment')?.id, 'kimi-code')
  assert.ok(!JSON.stringify(envOptions).includes(envFixture))
  assert.ok((await call('testProvider','kimi-code')).ok)
  // 文件选择器只返回当前临时目录中的合成 Dump。实际 IPC、原生引擎、持久化与渲染均不替换。
  const runFixture=async (name, state) => {
    selection=join(temp,name+'.dmp')
    await click('[data-action="open-file"]')
    await until('document.querySelector(".brief h1")?.innerText.includes("特权指令异常")')

    for (let i=0;i<70;i++){
      const [entry]=await call('listSessions')
      if(entry?.state===state)break
      if(['completed_local','completed_ai','failed'].includes(entry?.state))throw Error('Unexpected state '+entry?.state)
      await pause(80)
    }
    const [entry]=await call('listSessions')
    assert.equal(entry.state,state)
    await pause(140)
    const record=await call('getSession',entry.id)
    assert.equal(record.dump.architecture,'x64')
    assert.ok(record.evidence.some(e=>e.command==='FaultContext'))
    return record
  }
  const removeFixture=async()=>{
    await click('[aria-label="删除历史记录"]')
    await click('[data-action="delete"]')
    await until(find('.welcome'))
    if(await js('!!document.querySelector(".toast button")')) await click('.toast button')
  }
  const offline=await runFixture('matched','completed_local')
  assert.equal(offline.report.brief.subject,'ExampleIO.sys')
  assert.equal(offline.report.brief.offset,'0x3420')
  assert.equal(anonymous.length,0)
  await shot('diagnosis')
  await click('.basis [data-ref="ev-002"]')
  await until('document.querySelector(".terminal mark[data-active=true]")?.textContent.trim()==="ExampleIO.sys"')
  await click('[data-tab="overview"]')
  await until(find('.brief h1'))
  await js(`Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async s => { window.__copiedFixture = s } } })`)
  await click('[data-action="copy-brief"]')
  const summary=await js('window.__copiedFixture')
  assert.match(summary,/ExampleIO\.sys/)
  assert.match(summary,/0x3420/)
  assert.doesNotMatch(summary,/fffff|\.dmp|Users|ADDR_/i)
  await js('delete navigator.clipboard; delete window.__copiedFixture')
  assert.ok(await js('document.querySelector(".ai-absent")?.innerText.includes("未开启 AI")'))
  await click('[data-action="diagnose-saved"]')
  assert.ok(await js('document.querySelector("dialog")?.innerText.includes("仅当前这份记录")'))
  await click('[data-action="enable-joint"]')
  await until(find('.joint-result'))
  const enhanced=await call('getSession',offline.id)
  assert.equal(enhanced.report.source,'kimi')
  assert.equal(enhanced.report.joint.rounds.length,2)
  assert.equal(enhanced.localAssessment.brief.subject,offline.report.brief.subject)
  assert.equal((await call('listSessions')).length,1)
  assert.equal(await js('document.querySelector("[data-action=sidebar-joint]").getAttribute("aria-pressed")'),'false')
  assert.equal(anonymous.length,2)
  anonymous.length=0
  await removeFixture()
  for(const [name,basis] of [['conflict','conflict'],['missing','none']]){
    const limited=await runFixture(name,'completed_local')
    assert.equal(limited.report.brief.basis,basis)
    assert.equal(limited.report.brief.subject,'暂时无法定位')
    await shot(name)
    await removeFixture()
  }
  if(existsSync(join(temp,'power.dmp'))){
    cpSync(join(temp,'symbol-fixture'),join(temp,'KernelDumpAgent','symbols'),{recursive:true})
    selection=join(temp,'power.dmp')
    await click('[data-action="open-file"]')
    await until('document.querySelector(".brief h1")?.innerText.includes("电源请求")')
    await until('document.querySelector(".finding-name")?.innerText.includes("ExampleIO.sys")')
    await until(find('[aria-label="删除历史记录"]'))
    const [entry]=await call('listSessions')
    const record=await call('getSession',entry.id)
    assert.equal(record.report.symbolHealth.status,'healthy')
    assert.equal(record.report.brief.basis,'power')
    assert.ok(record.report.brief.reasons.some(r=>r.text.includes('设置电源状态')))
    assert.equal(anonymous.length,0)
    await shot('power')
    await removeFixture()
  }
  await click('[data-action="joint-mode"]')
  await shot('consent')
  await click('[data-action="enable-joint"]')
  await until('[...document.querySelectorAll("[data-action=joint-mode]")].some(b=>b.getAttribute("aria-pressed")==="true")')
  await shot('joint-home')
  for(const [behavior,expected] of [['normal',2],['enough',1],['error',1]]){
    jointBehavior=behavior
    const start=anonymous.length
    const record=await runFixture('matched',behavior==='error'?'completed_local':'completed_ai')
    assert.equal(anonymous.length-start,expected)
    if(behavior!=='error'){
      assert.equal(record.report.joint.rounds.length,expected)
      assert.ok(await js('document.querySelector(".joint-result")?.innerText.includes("复测")'))
      if(behavior==='normal'){
        await shot('joint')
        await click('.joint-trace summary')
        assert.ok(await js('document.querySelector(".joint-trace")?.innerText.includes("指令指针")'))
        assert.ok(await js('document.querySelector(".sent-features")?.innerText.includes("0xc0000096")'))
        await click('.joint-trace summary')
        win.setContentSize(900,620)
        await pause(190)
        await shot('joint-compact')
        win.setContentSize(1440,900)
        await pause(160)
        await click('[data-source="local"]')
        assert.equal(await js('!!document.querySelector(".joint-result")'),false)
        await click('[data-source="kimi"]')
        await click('[data-action="export"]')
        await click('[data-export="html"]')
        const html=readFileSync(savedPath('kernel-report-0x7e-review.html', 1),'utf8')
        assert.match(html,/例|复测/)
        assert.doesNotMatch(html,/fffff80|0xffff|matched\.dmp|sk-kimi/i)
      }
    }else{
      assert.equal(record.report.brief.subject,'ExampleIO.sys')
      assert.ok(await js('document.querySelector(".run-banner")?.textContent.includes("503")'))
      await shot('joint-failure')
    }
    await removeFixture()
  }
  // 在 AI 已授权时直接打开刚刚导出的报告，不能触发二次发送或复制旧 AI 输出。
  const callsBeforeImport=anonymous.length
  selection=savedPath('kernel-report-0x7e-review.html', 1)
  await click('[data-action="open-file"]')
  await until('document.querySelector(".brief h1")?.innerText.includes("特权指令异常")')
  const [reopened]=await call('listSessions')
  const savedReport=await call('getSession',reopened.id)
  assert.equal(savedReport.report.fromHtml,true)
  assert.equal(savedReport.report.joint,undefined)
  assert.equal(savedReport.report.source,'local')
  assert.equal(savedReport.report.brief.subject,'ExampleIO.sys')
  assert.equal(anonymous.length,callsBeforeImport)
  assert.ok(!(await js('!!document.querySelector("[data-action=review]")')))
  await shot('reopened')
  await removeFixture()
  selection=join(temp,'legacy-example.html')
  await click('[data-action="open-file"]')
  await until('document.querySelector(".finding-name")?.innerText.includes("MockFilter.sys")')
  assert.ok(await js('document.querySelector(".basis")?.innerText.includes("17BDAB26")'))
  await shot('legacy')
  for (const [ref,term] of [['003','MockFilter.sys'],['004','+0xaf51']]){
    await click('.basis [data-ref="ev-'+ref+'"]')
    await until('document.querySelector(".terminal mark[data-active=true]")?.textContent.trim()==='+JSON.stringify(term))
    assert.ok(await js('document.querySelector(".terminal").scrollTop>800'))
    assert.equal(await js('!!document.querySelector("[data-action=raw]")'),false)
    await click('[data-tab="overview"]')
  }
  assert.equal(anonymous.length,callsBeforeImport)
  await removeFixture()
  await click('[data-action=local-mode]')
  assert.deepEqual(await call('listSessions'),[])
  selection=invalidDump
  console.log('真实 DbgEng 选文件、自动核对、置信边界、缺陷摘要、模拟联合诊断及断网回退通过')
  await call('saveSettings', { ...initial, selectedProviderId: 'kimi-open-cn', useEnvironmentKey: false })
  assert.ok((await call('getProviders')).every(p => !p.configured))
  assert.ok(!readFileSync(join(profile, 'settings.json'), 'utf8').includes(envFixture))
  view.reloadIgnoringCache()
  await new Promise(resolve => view.once('did-finish-load',resolve))
  await until(find('[data-action="settings"]') + ' && !' + find('[data-action="settings"]') + '.disabled')
  await shot('welcome')
  await click('[data-action="welcome-demo"]')
  await until(find('.finding-name'))
  assert.ok(await js("document.body.innerText.includes('samplebus.sys')"))
  assert.ok(await js("document.body.innerText.includes('0x9F')"))
  const readable = async () => {
    const layout = await js(`['.brief','.brief-grid','.suspect','.next-panel','.basis'].map(s=>{
      const el=document.querySelector(s)
      return [s,el.scrollWidth-el.clientWidth,el.getBoundingClientRect().bottom]
    })`)
    for (const [selector,x] of layout) assert.ok(x<=1,selector+' 内容被截断')
    assert.ok(await js('document.querySelector(".next-check").getBoundingClientRect().bottom<innerHeight-18'))
  }
  await shot('overview')
  await readable()
  await click('.text-status')
  assert.equal(await js("document.querySelector('.all-evidence [data-evidence][aria-pressed=true]').dataset.evidence"),'ev-002')
  await click('[data-tab="overview"]')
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
  await click('[data-evidence="ev-002"]')
  await js(`(() => {
    const field = document.querySelector('[aria-label="搜索证据"]')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(field,'poaction')
    field.dispatchEvent(new Event('input', {bubbles:true}))
  })()`)
  await until("document.querySelectorAll('[data-evidence]').length === 1")
  await until("document.querySelector('.terminal').innerText.includes('Pending')")
  assert.equal(await js("document.querySelectorAll('.stepper button:disabled').length"),2)
  await click('[data-action="raw"]')
  await until("document.querySelector('.terminal').innerText.includes('ffffa104')")
  await click('[aria-label="复制当前证据"]')
  assert.ok(await js("!!document.querySelector('[aria-label=确认复制原文]')"))
  await js(`(() => {
    const field = document.querySelector('[aria-label="搜索证据"]')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(field,'no-match-fixture')
    field.dispatchEvent(new Event('input', {bubbles:true}))
  })()`)
  await until(find('.no-results'))
  assert.equal(await js("document.querySelectorAll('.inspector,.console,.stepper').length"),0)
  assert.ok(!await js("document.body.innerText.includes('ffffa104')"))
  await click('.no-results button')
  await until(find('.inspector'))
  assert.equal(await js("document.querySelectorAll('.raw-warning').length"),0)
  await click('[data-tab="activity"]')
  await click('.event .link')
  await until(find('.all-evidence'))
  await click('[data-tab="overview"]')
  await click('[data-action="review"]')
  await until(find('.preview article'))
  assert.equal(await js("document.querySelectorAll('[data-action=send]').length"),0)
  await shot('review')
  await click('[data-action="rehearse"]')
  await until(find('[data-replay]'))
  assert.equal(await js("document.querySelectorAll('.rounds li').length"),3)
  await shot('loop')
  await click('[data-trace="ev-004"]')
  assert.ok(await js("document.querySelector('.replay-record').innerText.includes('KeBugCheckEx')"))
  await click('[data-action="again"]')
  await click('[data-select="ev-006"]')
  await click('[data-action="rehearse"]')
  await until(find('[data-replay]'))
  assert.equal(await js("document.querySelectorAll('.rounds li').length"),2)
  assert.ok(await js("document.querySelector('[data-replay]').innerText.includes('未能交叉验证')"))
  await click('[data-action="again"]')
  await click('[data-mode="single"]')
  assert.ok(await js(find('[data-action="send"]') + '.disabled'))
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
    const exported = readFileSync(savedPath('kernel-report-0x9f.' + format, format === 'html' ? 2 : 3), 'utf8')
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
  await readable()
  await click('.menu')
  await click('[data-action="settings"]')
  await shot('compact-settings')
  await click('dialog .icon')
  await click('[data-action="review"]')
  await shot('compact-review')
  await click('dialog .icon')
  view.setZoomFactor(1.25)
  await pause(160)
  await click('[data-ref="ev-006"]')
  await until(find('.all-evidence'))
  assert.ok(await js("document.querySelector('.terminal').innerText.includes('Pending')"))
  view.setZoomFactor(1)
  await click('[data-tab="overview"]')
  win.setContentSize(1366,768)
  await pause(200)
  await readable()
  win.setContentSize(1440,900)
  await pause(140)
  await click('.open-dump')
  await until("document.querySelector('.session-state')?.innerText.includes('分析失败')")
  assert.equal(await js('!!document.querySelector(".brief")'), false)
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
    seed.report.dump = { ...seed.dump }
    delete seed.report.synthetic
    seed.events = []
    const longLog = 'Worker!Routine\n'.repeat(1300) + 'First Hit.Fixture\n' +
      'Worker!Routine\n'.repeat(310) + 'Second Hit.Fixture'
    if (!round) {
      for (const items of [seed.evidence, seed.report.evidence]) {
        const item = items.find(e => e.id === 'ev-007')
        item.content = item.redactedContent = longLog
      }
    }
    const dir = join(temp, 'KernelDumpAgent', 'sessions', id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'session.json'), JSON.stringify(seed))
    const provider = 'kimi-open-cn'
    await call('declineCloudAnalysis', id)
    await until(find('.history-item'))
    await click('.history-item')
    if (round === 0) {
      await until(find('.finding'))
      await js("window.dispatchEvent(new KeyboardEvent('keydown',{key:'f',ctrlKey:true}))")
      await until("document.activeElement.matches('.evidence-list input')")
      await js(`(() => {
        const field = document.activeElement
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(field,'hit.fixture')
        field.dispatchEvent(new Event('input',{bubbles:true}))
      })()`)
      await until("document.querySelector('.hit-navigation')?.innerText.includes('1301')")
      assert.equal(await js("document.querySelector('.terminal pre').textContent"), longLog)
      const visibleHit = `(() => {
        const box=document.querySelector('.terminal').getBoundingClientRect()
        const hit=document.querySelector('.terminal mark[data-active=true]').getBoundingClientRect()
        return hit.top>=box.top && hit.bottom<=box.bottom
      })()`
      await until(visibleHit)
      await js("window.dispatchEvent(new KeyboardEvent('keydown',{key:'F3'}))")
      await until("document.querySelector('.hit-navigation')?.innerText.includes('1612')")
      await until(visibleHit)
      await js(`Object.defineProperty(navigator, 'clipboard', { configurable: true,
        value: { writeText: async s => { window.__copiedFixture = s } } })`)
      await click('[aria-label="复制当前证据"]')
      assert.equal(await js('window.__copiedFixture'), longLog)
      await js('delete navigator.clipboard; delete window.__copiedFixture')
      await click('[aria-label="上一个匹配"]')
      await until("document.querySelector('.hit-navigation')?.innerText.includes('1301')")
      await until(visibleHit)
      await shot('search')
      await click('[data-tab="overview"]')
      await click('[data-action="review"]')
      await click('[data-select="ev-006"]')
      await click('[data-action="configure"]')
      await until(find('dialog.settings'))
      await click('dialog .icon')
      await until(find('.preview article'))
      assert.equal(await js(find('[data-select="ev-006"]')+'.checked'),false)
      assert.ok(await js("document.querySelector('.related-note')?.textContent.includes('06')"))
      assert.ok(await js("!!document.querySelector('[data-select=\"ev-006\"]').parentElement.querySelector('.relevant')"))
      await click('dialog .icon')
    }
    const choices = await call('saveProviderKey', provider, fakeKey)
    assert.ok(!JSON.stringify(choices).includes(fakeKey))
    assert.ok(!readFileSync(join(profile, 'credentials.json'), 'utf8').includes(fakeKey))
    assert.ok((await call('testProvider', provider)).ok)
    assert.equal(modelQueries, round + 1)
    const first = reviews.length
    if (round === 0) {
      behavior = 'failure'
      await click('[data-action="review"]')
      await click('[data-action="send"]')
      await until(find('.run-banner.failed'))
      assert.ok(await js("document.querySelector('.run-banner').innerText.includes('HTTP 503')"))
      assert.equal(reviews.length, first + 1)
      await shot('failure')
      behavior = 'normal'
      await click('.run-banner .secondary')
    } else await click('[data-action="review"]')
    await until(find('.preview article'))
    const offset=reviews.length
    const loop=round % 2 === 0
    if (!loop) await click('[data-mode="single"]')
    await click('[data-select="ev-005"]')
    await click('[data-action="request"]')
    await until(find('[data-request]'))
    const shown = JSON.parse(await js(find('[data-request]') + '.textContent'))
    assert.equal(reviews.length, offset)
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
    assert.equal(reviews.length, offset + (loop ? 3 : 1))
    assert.equal(reviews[offset], JSON.stringify(shown))
    for (const body of reviews.slice(offset)) assert.doesNotMatch(body, /ev-005|fixture\.dmp|ffffa104|ev-002|ev-007/)
    const saved = await call('getSession', id)
    assert.ok(saved.localAssessment)
    assert.equal(saved.dump.fileName, 'fixture.dmp')
    assert.equal(saved.report.review.rounds.length,loop ? 3 : 1)
    await click('.trace summary')
    if (loop) {
      await click('[data-trace="ev-006"]')
      assert.ok(await js("document.querySelector('.terminal').innerText.includes('Pending')"))
      if (round === 0) await shot('ai-report')
    }
    if (round === 0) {
      await click('[data-action="export"]')
      await click('[data-export="json"]')
      const cloud = JSON.parse(readFileSync(savedPath('kernel-report-0x9f-review.json', 4),'utf8'))
      assert.equal(cloud.source,'kimi')
      assert.equal(cloud.review.rounds.length,3)
      assert.ok(!JSON.stringify(cloud).includes(fakeKey))
    }
    await click('[data-source="local"]')
    assert.equal(await js("document.querySelector('.finding-name h3').innerText"), 'samplebus.sys')
    if (round === 0) {
      await click('[data-action="export"]')
      await click('[data-export="json"]')
      const local = JSON.parse(readFileSync(savedPath('kernel-report-0x9f.json', 5),'utf8'))
      assert.equal(local.source,'local')
      assert.ok(!local.review)
    }
    await click('[data-source="kimi"]')
    assert.ok(await js("document.body.innerText.includes('测试服务复核成功')"))
    assert.equal((await call('getSession', id)).report.rootCause.confidence, 'medium')
    if (round === 0) {
      const beforeRepeat = reviews.length
      await click('[data-action="review"]')
      await until(find('.preview article'))
      assert.equal(await js(find('[data-select="ev-005"]') + '.checked'), false)
      assert.ok(await js("document.querySelector('.review-notice').innerText.includes('替换上次复核意见')"))
      assert.equal(reviews.length, beforeRepeat)
      behavior = 'failure'
      await click('[data-action="send"]')
      await until(find('.run-banner.failed'))
      assert.equal(reviews.length, beforeRepeat + 1)
      assert.ok(await js("document.querySelector('.run-banner').innerText.includes('保留上次复核')"))
      const preserved = await call('getSession', id)
      assert.equal(preserved.state, 'completed_ai')
      assert.deepEqual(preserved.report, saved.report)
      assert.deepEqual(preserved.localAssessment, saved.localAssessment)
      behavior = 'normal'
      await click('.run-banner .secondary')
      await until(find('.preview article'))
      await click('[data-mode="single"]')
      await click('[data-action="send"]')
      await until("document.querySelector('.trace summary')?.innerText.includes('单次复核')")
      assert.equal(await js("!!document.querySelector('.run-banner.failed')"),false)
      assert.equal(reviews.length, beforeRepeat + 2)
      assert.doesNotMatch(reviews.at(-1), /ev-005|测试服务复核成功|fixture\.dmp/)
    }
    await click('[aria-label="删除历史记录"]')
    await click('[data-action="delete"]')
    await until(find('.welcome'))
    const cleared = await call('deleteProviderKey', provider)
    assert.ok(cleared.every(p => !p.configured))
    assert.deepEqual(await js('window.kernelDump.listSessions()'), [])
  }
  console.log('已验证普通会话', repeat, '个 · 含重选证据、保留上次报告与再次复核，共模拟', reviews.length, '次模型请求')
  assert.deepEqual(errors, [])
  assert.deepEqual(blocked, [])
  console.log('界面回归通过 · 真实 IPC、示例、证据、复核预览、导出、设置、异常转储、删除记录、密钥加解密、模拟复核 · 页面零联网请求')
}
