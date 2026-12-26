// 只接受代码生成的材料。正式窗口不注册测试后门，操作经过生产 preload 与真实的 DbgEng。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync, existsSync, lstatSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fixtureDump } from './fixture-dump.mjs'
import { executeZeroFixture, faultAccessFixture, powerFixture } from './v2-native-fixture.mjs'
import { createDesktopRun, disposeDesktopRun, launchDesktop, createDesktopModel } from './v2-desktop-driver.mjs'

const zip = process.argv.includes('--zip')
const archive = process.argv.includes('--archive') || zip
const directory = zip ? 'zip' : archive ? 'installer' : 'desktop'
const report = {
  artifact: directory,
  material: 'generated-only',
  model: 'mock-loopback',
  screens: [],
  results: []
}
let folder = realpathSync('.')
for (const leaf of ['release', 'verification', directory]) {
  folder = join(folder, leaf)
  if (!existsSync(folder)) mkdirSync(folder)
  assert(lstatSync(folder).isDirectory() && realpathSync.native(folder).toLowerCase() === folder.toLowerCase())
}
function result(label) {
  report.results.push(label)
  console.log('✔ ' + label)
}
const hash = (a) => createHash('sha256').update(a).digest('hex')
function output(name) {
  assert.match(name, /^[\w-]+\.(?:png|json|html)$/)
  const path = join(folder, name)
  if (existsSync(path)) assert(lstatSync(path).isFile() && lstatSync(path).nlink === 1)
  return path
}
const root = createDesktopRun('ui')
const mock = await createDesktopModel({ contradict: true })
const native = fixtureDump()
const trials = [
  ['合成 · 线程异常.dmp', native],
  ['合成 · 多设备电源.dmp', powerFixture()],
  ['合成 · 完全重复.dmp', native],
  ['合成 · 损坏的转储.dmp', Buffer.alloc(2048)],
  ['合成 · 访问异常.dmp', faultAccessFixture('image')],
  ['合成 · 恢复电源.dmp', powerFixture('resume')],
  ['合成 · PnP 持锁.dmp', powerFixture('pnp')],
  ['合成 · 分块核验.dmp', Buffer.concat([native], 96 * 1024 * 1024)],
  ['合成 · 访问参数缺失.dmp', faultAccessFixture('short')],
  ['合成 · 零地址执行.dmp', executeZeroFixture()],
  ['合成 · 设备超时快照.dmp', fixtureDump({ code: 0x141 }).fill(0, 0x40, 0x60)]
].map(([name, data]) => {
  const path = join(root, name)
  writeFileSync(path, data, { flag: 'wx' })
  return { path, hash: hash(data) }
})
async function check(d, scale) {
  const { app, page } = d
  const links = []
  page.setDefaultTimeout(7500)
  page.on('request', (r) => {
    if (/^https?:|^wss?:/i.test(r.url())) links.push(r.url().split(':')[0])
  })
  const test = (id) => page.getByTestId(id)
  const btn = (name) => page.getByRole('button', { name, exact: true })
  const text = (t) => page.getByText(t, { exact: true })
  const key = (key) => page.keyboard.press(key)
  const nav = (k) => test('nav-' + k).click()
  const idle = async () => d.waitForState((s) => !s.task)
  const close = async () => {
    const before = await page.locator('dialog[open]').count()
    assert(before)
    await key('Escape')
    await page.waitForFunction((n) => document.querySelectorAll('dialog[open]').length < n, before)
  }
  const resize = async (w, h) => {
    // 始终操作当前页面所属的窗口。Windows 如果仍在切换还原状态，前一次调整可能未被采用。
    const win = await app.browserWindow(page)
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        const measured = await win.evaluate((b, [w, h]) => {
          if (b.isMaximized()) b.unmaximize()
          b.setContentSize(w, h)
          return b.getContentSize()
        }, [w, h])
        try {
          await page.waitForFunction(([w, h]) => Math.abs(innerWidth - w) < 2 && Math.abs(innerHeight - h) < 2,
            [w, h], { timeout: 2500 })
          return
        } catch (error) {
          if (error.name !== 'TimeoutError' || attempt === 2) throw error
          console.warn('调整窗口未生效，再次定位原窗口', { w, h, measured, attempt })
        }
      }
    } finally {
      await win.dispose()
    }
  }
  const screen = async (name, delay = 225) => {
    if (delay) await page.waitForTimeout(delay)
    const metrics = await page.evaluate(() => {
      const overs = []
      for (const el of document.querySelectorAll(
        '.shell,.top-bar,.page-header,.workspace,.stage,.page-content,.home,.chat-log,.composer-box,.copilot,.status-bar,.surface[open],.surface-body,.settings-body,.model-fields,.model-actions,.consent-policy,.form-stack,.raw-layout,.graph-toolbar,.report-view,.dialog-pad,.scene-list,.module-table,.matrix-wrap,.symbol-config,.nav-upper,.position-proof,.position-line,.demo-controls'
      )) {
        const rect = el.getBoundingClientRect()
        if (!rect.width || !rect.height) continue
        if (el.scrollWidth > el.clientWidth + 3 || rect.left < -2 || rect.right > innerWidth + 2)
          overs.push([el.className, el.scrollWidth, el.clientWidth, rect.left, rect.right])
      }
      return {
        w: innerWidth,
        h: innerHeight,
        dpr: devicePixelRatio,
        overs,
        theme: document.documentElement.dataset.theme
      }
    })
    const image = await page.screenshot({ path: output(name + '.png'), animations: 'disabled', scale: 'device' })
    assert.ok(image.length > 5000, '截图异常')
    assert.ok(Math.abs(metrics.dpr - scale) < 0.02)
    report.screens.push({ name, ...metrics, sha256: hash(image) })
    assert.deepEqual(metrics.overs, [], name + ' 横向溢出')
  }
  const drag = async (files) => {
    for (const file of files) assert(trials.some((x) => x.path === file))
    const cdp = await page.context().newCDPSession(page)
    try {
      for (const type of ['dragEnter', 'dragOver', 'drop']) {
        await cdp.send('Input.dispatchDragEvent', {
          type,
          x: 440,
          y: 300,
          data: { files, items: [], dragOperationsMask: 1 }
        })
      }
    } finally {
      await cdp.detach()
    }
  }
  const idleToast = async () => {
    const toast = page.locator('.toast')
    if (await toast.isVisible()) await toast.locator('.toast-dismiss').click()
  }
  const openDemo = async (branch) => {
    await page.getByLabel('合成练习分支').selectOption(branch)
    await test('demo').click()
    if (branch === 'counterexample' && scale === 1) {
      await page.locator('.progress-item').waitFor()
      await screen('analysis', 25)
    }
    const { file } = await d.waitForState((s) => s.file?.replay === branch && !s.task)
    assert(file.samples.length === 3 && file.judgments.length)
    return file
  }
  const reviewGraph = async (suffix) => {
    await nav('graph')
    await page.locator('[data-node]').first().waitFor()
    const graph = page.locator('.canvas')
    assert((await graph.locator('[data-node]').count()) >= 8)
    await page.mouse.move(12, 9)
    const checkLegend = async (expected) => {
      const bounds = await graph.boundingBox(), controls = await page.locator('.graph-controls').boundingBox()
      assert(controls.y >= bounds.y + bounds.height - 1, '图例和操作区不能覆盖任何节点')
      const legend = test('graph-legend')
      const style = await legend.locator('svg path').evaluateAll(nodes => nodes.map(path => {
        const line = getComputedStyle(path), box=path.parentElement.getBoundingClientRect()
        return [line.stroke, line.strokeDasharray, box.width>0 && box.height>0]
      }))
      const present = await graph.locator('.graph-node,.edge').evaluateAll(nodes =>
        Array.from(new Set(nodes.flatMap(el=>[...el.classList]).filter(k=>/^(level|edge)-/.test(k)).map(k=>k.split('-')[1]))).sort()
      )
      assert.deepEqual(await legend.locator('svg').evaluateAll(nodes => nodes.map(el => el.getAttribute('class').slice(5)).sort()), present)
      assert.equal(style.length,expected)
      assert.equal(new Set(style.map(row=>row.slice(0,2).join('/'))).size,expected)
      assert(style.every(row=>row[0]!=='none' && row[2]))
      assert(await legend.evaluate(el=>el.clientWidth>=el.scrollWidth-1))
    }
    await screen('graph' + suffix)
    await checkLegend(4)
    if (!suffix) {
      assert.ok((await graph.locator('.route-label').count()) >= 8)
      await btn('显示连线文字').click()
      assert.equal(await graph.locator('.route-label').count(), 0)
      await btn('显示连线文字').click()
      await btn('突出最近补查').click()
      assert.ok((await graph.locator('.graph-node.changed').count()) >= 2)
      await page.mouse.move(12, 9)
      await screen('graph-latest')
      await btn('突出最近补查').click()
    }
    const choice = graph.locator('[data-node].level-conflict').first()
    const startingZoom = parseInt(await page.getByTitle('原始大小').innerText())
    await choice.click()
    await page.locator('.inspect-data .refs').waitFor()
    const inspected = await d.snapshot()
    const [sideB,sideC] = ['B','C'].map(id=>inspected.file.samples.find(s=>s.id===id))
    const orderedRefs = test('graph-handoff-refs').locator('button.ref')
    assert.deepEqual((await orderedRefs.allTextContents()).slice(0,4),
      [sideB.waits.ref,sideC.waits.ref,sideB.power.ref,sideC.power.ref])
    await screen('graph-selected' + suffix)
    if (suffix) {
      assert(startingZoom < 78)
      assert(parseInt(await page.getByTitle('原始大小').innerText()) >= 88)
      const focused = graph.locator('[data-node]:not(.dim)')
      assert.equal(await focused.count(), 3)
      assert(
        await focused.evaluateAll((nodes) =>
          nodes.every((node) => {
            const view = node.closest('.canvas').getBoundingClientRect(),
              box = node.getBoundingClientRect()
            return (
              box.top >= view.top &&
              box.bottom < view.bottom - 40 &&
              box.left >= view.left &&
              box.right <= view.right
            )
          })
        )
      )
      await btn('返回全览').click()
      await page.locator('.inspect-guide').waitFor()
      await page.waitForFunction(
        (z) => parseInt(document.querySelector('[title="原始大小"]').innerText) === z,
        startingZoom
      )
      await choice.click()
      await btn('返回全览').waitFor()
      await btn('缩小').click()
      assert.equal(await btn('返回全览').count(), 0)
      const manual = await page.getByTitle('原始大小').innerText()
      await btn('取消选择').click()
      await choice.click()
      assert.equal(await page.getByTitle('原始大小').innerText(), manual)
    }
    await btn('聚焦关联').click()
    assert((await graph.locator('[data-node]').count()) < 10)
    await page.locator('.inspection button.ref').first().click()
    await test('raw-content').waitFor()
    await close()
    await btn('还原全图').click()
    await btn('取消选择').click()
    await btn('展开细节').click()
    await page.waitForFunction(() => document.querySelectorAll('[data-node]').length >= 19)
    await test('graph-locator').waitFor()
    assert.ok(parseInt(await page.getByTitle('原始大小').innerText()) >= 84)
    await screen('graph-detail' + suffix)
    await page.getByTitle('定位样本 C').click()
    await page.locator('[data-node="graph-C-stop"].selected').waitFor()
    const transform = () => graph.locator('.map').evaluate((el) => el.style.transform)
    const centered = await transform()
    // 重开后显示下一次手工核验的判断，已不含上一轮助手提出的假设。
    await checkLegend(suffix ? 4 : 5)
    await page.getByTitle('定位样本 C').press('ArrowLeft')
    assert.notEqual(await transform(),centered)
    assert.equal(await graph.locator('[data-node="graph-C-stop"].selected').count(),1)
    const previous = await transform()
    const mini = await test('graph-locator').boundingBox()
    await page.mouse.move(mini.x + mini.width * 0.5, mini.y + mini.height * 0.45)
    await page.mouse.down()
    await page.mouse.move(mini.x + mini.width * 0.49, mini.y + mini.height * 0.25, { steps: 4 })
    await page.mouse.up()
    assert.notEqual(await transform(), previous)
    await btn('取消选择').click()
    const find = page.getByPlaceholder('查找节点或编号')
    await find.fill('AsterFlt')
    await find.press('Enter')
    await page.locator('[data-node].found.selected').waitFor()
    if (!suffix) {
      await btn('核对模块').click()
      await text('PDB 身份与来源').waitFor()
      await close()
    }
    await btn('放大').click()
    await btn('缩小').click()
    await btn('适应窗口').click()
    await find.clear()
    await btn('关键路径').click()
    await page.locator('[data-edge]').first().focus()
    await key('Enter')
    await page.locator('.edge-endpoints').waitFor()
    await page.locator('.inspection button.ref').first().click()
    await test('raw-content').waitFor()
    await close()
  }
  await test('home').waitFor()
  if (scale !== 1) {
    await resize(892, 612)
    await screen('small-' + scale * 100)
    await test('history').click()
    await page.locator('dialog .case-link').filter({ hasText: '已复查的待机调查' }).first().click()
    await d.waitForState((s) => s.file?.title === '已复查的待机调查' && !s.task)
    await screen('small-results-' + scale * 100)
    await test('show-agent').click()
    await screen('small-chat-' + scale * 100)
    assert.match(await page.locator('.revision-link').first().innerText(), /当时 v3 · 当前 v4/)
    await page.locator('.revision-link').first().click()
    await test('revision-diff').waitFor()
    assert.equal(await page.getByLabel('对照起点').inputValue(), '3')
    assert.equal(await page.getByLabel('对照终点').inputValue(), '4')
    assert.match(await test('revision-diff').innerText(), /判断和引用未变/)
    await page.getByLabel('对照起点').selectOption('1')
    await screen('small-revisions-' + scale * 100)
    assert.match(await test('revision-BC').innerText(), /存在反例/)
    await close()
    await btn('收起调查助手').click()
    await nav('compare')
    await screen('small-compare-' + scale * 100)
    await reviewGraph('-' + scale * 100)
    await nav('symbols')
    await screen('small-symbols-' + scale * 100)
    await key('Control+,')
    await test('probe-state').waitFor()
    assert.ok(
      await page.locator('.model-actions').evaluate((el) => {
        const dialog = el.closest('dialog')
        const box = dialog.getBoundingClientRect()
        const surface = dialog.querySelector('.surface-body')
        const controls = [el, ...el.querySelectorAll('button')]
        return (
          surface.scrollHeight <= surface.clientHeight + 1 &&
          controls.every((c) => {
            const r = c.getBoundingClientRect()
            return (
              r.width > 0 &&
              r.height > 0 &&
              r.bottom <= box.bottom + 1 &&
              r.top >= box.top - 1 &&
              r.left >= box.left - 1 &&
              r.right <= box.right + 1
            )
          })
        )
      }),
      '小窗下模型操作须保留在弹窗内，禁止嵌套滚动挤出操作'
    )
    await screen('small-settings-' + scale * 100)
    await close()
    await test('report').click()
    await btn('离线报告').click()
    await screen('small-report-' + scale * 100)
    await close()
    assert.deepEqual(links, [])
    assert.deepEqual(d.errors, [])
    result('窗口 ' + scale * 100 + '% · 历史、助手、对比、图谱、符号、设置、报告')
    return
  }
  await resize(1440, 900)
  const initial = await d.snapshot()
  assert.equal(initial.engine, true)
  assert.equal(initial.dia, !archive)
  await screen('home')
  await test('history').click()
  await text('还没有案件').waitFor()
  await screen('empty')
  await close()
  await key('Control+k')
  await page.getByPlaceholder('输入操作、页面或案件名称…').fill('快速指南')
  await key('Enter')
  await page.locator('dialog.guide,dialog .guide').waitFor()
  await screen('guide')
  await close()
  await btn('切换至浅色').click()
  await screen('home-light')
  await btn('切换至深色').click()
  await resize(905, 625)
  await screen('small-home')
  await resize(1440, 900)
  result('首次打开 · 空历史、快捷键、明暗主题与窄窗口')
  const before = await openDemo('counterexample')
  const pair = (f) => f.judgments.at(-1).pairs.find((p) => p.left === 'B' && p.right === 'C')
  assert.notEqual(pair(before).kind, 'separate')
  await screen('overview')
  await test('suggestion-1').click()
  await test('completed-turn').waitFor()
  const { file } = await d.waitForState((s) => s.file?.turns.length === 1 && !s.task)
  assert.equal(pair(file).kind, 'separate')
  const added = file.evidence.slice(before.evidence.length).filter((e) => e.op === 'wait')
  assert.deepEqual(added.map((e) => e.target).sort(), ['B', 'C'])
  const direct = await page.locator('.finding-header .refs .ref').allTextContents()
  assert.ok(added.every((e) => direct.includes(e.id)))
  await screen('result')
  await page.locator('.revision-link').first().click()
  await test('revision-BC').waitFor()
  assert.equal(await page.getByLabel('对照起点').inputValue(), '1')
  assert.equal(await page.getByLabel('对照终点').inputValue(), '3')
  const bcChange = test('revision-BC')
  assert.match(await bcChange.innerText(), /异常特征相似[\s\S]*存在反例/)
  assert.deepEqual(
    (await bcChange.locator('.diff-cited .ref').allTextContents()).sort(),
    added.map((e) => e.id).sort()
  )
  await screen('revision')
  await bcChange.locator('summary').click()
  await page.locator('.revision-diff').evaluate((el) => (el.parentElement.scrollTop = el.scrollHeight))
  assert(
    await page
      .getByLabel('对照起点')
      .evaluate((el) => el.getBoundingClientRect().top >= el.closest('.surface-body').getBoundingClientRect().top)
  )
  await bcChange.evaluate((el) => (el.parentElement.parentElement.scrollTop = 0))
  await screen('revision-expanded')
  await bcChange.locator('.diff-cited .ref').first().click()
  await test('raw-content').waitFor()
  await close()
  await test('revision-diff').waitFor()
  await page.getByLabel('对照终点').selectOption('2')
  assert.equal(await page.getByLabel('对照起点').locator('option').count(), 1)
  assert.doesNotMatch(await test('revision-diff').innerText(), /存在反例/)
  await close()
  await page.locator('.trace-head').first().click()
  await page.locator('.trace-item').first().waitFor()
  await screen('chat')
  await page.locator('.trace-head').first().click()
  await page.locator('.hypotheses summary').first().click()
  assert((await page.locator('.hypotheses[open]>div').count()) > 0)
  await page.locator('.finding-header .refs .ref').first().click()
  await test('raw-content').waitFor()
  await page.getByPlaceholder('在完整原文中查找').fill('state')
  await page.locator('mark').waitFor()
  await screen('evidence')
  await close()
  await btn('对比样本 A / C').click()
  assert.deepEqual(await page.locator('.pair-picker .selected span').allTextContents(), ['A / C', '不足'])
  assert.equal(await page.getByLabel('提问范围').inputValue(), 'AC')
  await page.locator('.pair-picker').getByText('B / C').click()
  assert.deepEqual(await page.locator('.pair-picker .selected span').allTextContents(), ['B / C', '分查'])
  assert.equal(await page.getByLabel('提问范围').inputValue(), 'BC')
  await screen('compare')
  for (const id of ['C', 'B']) {
    await btn('记录 ' + id).click()
    assert.equal(await page.getByLabel('关联范围').inputValue(), id)
    assert.equal(await page.getByLabel('本组结果').inputValue(), '')
    await close()
  }
  await page.getByLabel('仅显示差异').check()
  await page.locator('.matrix tbody tr.different').first().waitFor()
  assert.equal(await page.locator('tbody tr:not(.different)').count(), 0)
  assert(
    !(await page
      .locator('tbody')
      .innerText()
      .then((text) => /0xffff/i.test(text)))
  )
  await screen('differences')
  await page.locator('.pair-picker button').last().click()
  await page.getByLabel('仅显示差异').uncheck()
  await reviewGraph('')
  result('联合查证 · B / C 从初判到反例，直达两份新记录和图谱连线')
  await nav('symbols')
  await screen('symbols')
  await page.getByLabel('查找模块').fill('HorizonHid')
  await page.locator('button.module-row').first().click()
  await text('PDB 身份与来源').waitFor()
  const identity = await test('pdb-identity').innerText()
  for (const part of ['期望 GUID / Age', '快照未保留候选 GUID / Age', '未记录已加载 PDB']) assert(identity.includes(part), part)
  assert(!identity.includes('已核实加载'))
  await screen('module')
  await close()
  await nav('records')
  await screen('records')
  await page.getByLabel('筛选记录').selectOption('missing')
  assert((await page.locator('.record').count()) > 0)
  await page.getByLabel('搜索记录').fill('无法匹配的编号-ZZ')
  await text('未找到相符记录').waitFor()
  await page.getByLabel('筛选记录').selectOption('')
  await page.getByLabel('搜索记录').clear()
  await btn('只读工具').first().click()
  await screen('tool')
  await btn('执行查询').click()
  await test('raw-content').waitFor()
  await close()
  await idleToast()
  await nav('lab')
  await screen('lab')
  await btn('添加复测').click()
  await page.getByLabel('构建或驱动版本').fill('build-lab-42')
  await page.getByLabel('场景与触发条件').fill('合成练习的唤醒观察')
  await page.getByLabel('相同结果的次数').fill('12')
  await page.getByLabel('控制变量与备注').fill('仅用于验收 <sample> & 合成备注')
  assert.equal(await btn('保存复测').isDisabled(), true)
  await page.getByLabel('本组结果').selectOption('pass')
  await screen('trial')
  await btn('保存复测').click()
  await d.waitForState((s) => s.file?.experiments.length === 1 && !s.task)
  await idleToast()
  await nav('versions')
  assert.match(await page.locator('.version-row').first().innerText(), /到达目标未复现 12 次/)
  await screen('versions')
  await test('diff-v1').click()
  await test('revision-diff').waitFor()
  assert.match(await test('revision-BC').innerText(), /判断变化/)
  await close()
  await btn('对比样本 A / B').first().click()
  assert.deepEqual(await page.locator('.pair-picker .selected span').allTextContents(), ['A / B', '不足'])
  await nav('versions')
  await page.getByTitle('重命名案件').click()
  await page.getByLabel('案件名称').fill('已复查的待机调查')
  await btn('保存').click()
  await d.waitForState((s) => s.file?.title === '已复查的待机调查' && !s.task)
  result('模块和完整调试记录 · 范围筛选、只读补查、复测和历史版本')

  await test('report').click()
  await test('summary').waitFor()
  const summary = await test('summary').innerText()
  const linkage = summary.match(/KDA-[A-F0-9]{12}/)?.[0]
  assert(linkage, '缺陷摘要必须可回查原案')
  assert(!summary.includes('AsterFlt') && !summary.includes('合成备注'))
  assert.match(await test('report-output-note').innerText(), /剪贴板/)
  const focus = summary.split('样本 A ·')[0]
  assert(summary.includes('样本 A ·') && focus.includes('B / C'))
  const active = (await d.snapshot()).file
  for (const sample of active.samples.slice(1)) {
    assert(focus.includes(sample.power.ref))
    assert(focus.includes(sample.waits.ref))
  }
  await screen('summary')
  await test('copy-report').click()
  await idle()
  assert.equal(await d.copied(), summary)
  await idleToast()
  await btn('离线报告').click()
  assert.match(await test('report-output-note').innerText(), /离线/)
  const frame = page.frameLocator('iframe')
  await frame.locator('h1').waitFor()
  await screen('report')
  await d.queueSave(join(root, 'offline.html'))
  await test('export-report').click()
  await d.waitForState((s) => !s.task && existsSync(join(root, 'offline.html')))
  const html = readFileSync(join(root, 'offline.html'), 'utf8')
  assert(html.includes(linkage), '离线报告与摘要使用同一交接编号')
  assert(html.includes('内核崩溃调查报告') && html.includes('合成回放') && !/<script\b/i.test(html))
  assert(!html.includes('AsterFlt') && !html.includes('合成备注') && !html.includes(root))
  writeFileSync(output('example-report.html'), html)
  await idleToast()
  await page.getByRole('switch', { name: /显示模块名/ }).click()
  await frame.locator('body').getByText('AsterFlt.sys', { exact: false }).first().waitFor()
  await page.getByRole('switch', { name: /复测原文/ }).click()
  await frame
    .getByText(/仅用于验收 <sample> & 合成备注/)
    .first()
    .waitFor()
  await page.getByRole('switch', { name: /显示模块名/ }).click()
  await frame.getByText('AsterFlt.sys', { exact: false }).first().waitFor({ state: 'hidden' })
  await frame
    .getByText(/仅用于验收 <sample> & 合成备注/)
    .first()
    .waitFor()
  await frame.locator('h1').waitFor()
  await close()
  await test('history').click()
  const activeSummary = page.locator('dialog .case-link').filter({ hasText:'已复查的待机调查' }).first()
  assert((await activeSummary.innerText()).includes('v' + active.judgments.at(-1).version + ' · 3 份 · B / C · 发现反例，建议分开复现'))
  await screen('history')
  await resize(860,580)
  await screen('history-narrow')
  const summarySize = await page.locator('.history-view .case-title small').evaluateAll(rows=>
    rows.map(el=>({w:el.scrollWidth - el.clientWidth,h:el.scrollHeight-el.clientHeight})))
  assert(summarySize.length && summarySize.every(({w,h})=>w<=1 && h<=1),JSON.stringify(summarySize))
  await resize(1440,900)
  await close()
  result('交接 · 摘要和 HTML 分开预览，模拟剪贴板、默认脱敏与模块名可见性')
  await page.getByTitle('开始页', { exact: true }).click()
  await test('home').waitFor()
  await d.queueOpen([trials[3].path])
  await test('import').click()
  const issue = page.locator('.dropzone [role=alert]')
  await issue.waitFor()
  assert.match(await issue.innerText(), /文件头不属于支持的 Windows 内核转储[\s\S]*PAGEDU64/)
  assert.equal(await page.locator('.toast.bad').count(), 0)
  await screen('error')
  await d.queueOpen([trials[0].path, trials[3].path])
  assert.match(await test('import').innerText(), /重新选择/)
  await test('import').click()
  await page.getByText(/第 2 份 · 文件头/).waitFor()
  assert.equal((await d.snapshot()).file, null)
  assert(!(await issue.innerText()).includes(root))
  await btn('关闭提示').click()
  await issue.waitFor({ state: 'hidden' })
  await page.locator('.toast.bad').waitFor({ state: 'hidden' })
  await drag([trials[0].path])
  const one = await d.waitForState((s) => s.file?.samples[0]?.open?.value.code === 0x7e && !s.task)
  assert(!one.file.replay && one.file.evidence.some((e) => e.source === 'dbgeng'))
  assert.match(await page.locator('.finding-header').innerText(), /部分可读[\s\S]*位置已核实/)
  const missing = one.file.samples[0].coverageRefs
  assert.ok(missing.length)
  assert.ok(
    missing.every((id) =>
      one.file.evidence.find((e) => e.id === id && e.target === 'A' && e.coverage !== 'complete')
    )
  )
  await screen('single')
  await test('baseline-gaps').click()
  await test('raw-content').waitFor()
  assert.match(await page.locator('dialog[open]').innerText(), new RegExp(missing[0]))
  await close()
  await page.getByLabel('调查问题').fill('合成草稿')
  await btn('追问此模块').click()
  await page.getByText(/已保留未发送的问题/).waitFor()
  assert.equal(await page.getByLabel('调查问题').inputValue(), '合成草稿')
  await idleToast()
  await page.getByLabel('调查问题').clear()
  await btn('追问此模块').click()
  await page.waitForFunction(() =>
    document.querySelector('textarea[aria-label="调查问题"]')?.value.includes('ExampleIO.sys')
  )
  assert.match(await page.getByLabel('调查问题').inputValue(), /ExampleIO\.sys/)
  assert.equal((await d.snapshot()).file.turns.length, 0, '准备问题不能触发调查或外发')
  await page.getByLabel('调查问题').clear()
  const checkManual = async (s) => {
    await test('manual-identity').waitFor()
    assert.equal(await test('manual-diagnostic').innerText(), '0x' + s.open.value.code.toString(16).toUpperCase())
    assert.deepEqual(await test('manual-identity').locator('[data-arg]').allTextContents(), s.open.value.args)
    assert.equal(await test('manual-identity').locator('.ref').first().innerText(), s.open.ref)
  }
  await btn('WinDbg 接管').click()
  await checkManual(one.file.samples[0])
  await resize(860,580)
  await screen('manual-narrow')
  const argOverflow = await test('manual-identity').locator('[data-arg]').evaluateAll(items=>items.map(el=>
    el.getBoundingClientRect().right - el.parentElement.getBoundingClientRect().right))
  assert.equal(argOverflow.length,4)
  assert(argOverflow.every(n=>n<=1),JSON.stringify(argOverflow))
  await resize(1440,900)
  assert.deepEqual(await page.locator('.manual-checks input').evaluateAll((items) => items.map((x) => x.value)), [
    '.bugcheck',
    'lm',
    'kv',
    '.exr ' + one.file.samples[0].open.value.args[2],
    '.cxr ' + one.file.samples[0].open.value.args[3],
    'kv'
  ])
  await page.locator('dialog .ref').first().click()
  await test('raw-content').waitFor()
  assert.match(await test('raw-content').innerText(), /args/)
  await close()
  await screen('windbg-checklist')
  await page.getByLabel('记录标题').fill('人工核对 · 合成文件')
  const note = 'a'.repeat(28000) + ' 分段查找唯一锚点 ' + '后续观察'.repeat(17560)
  await page.locator('dialog textarea').fill(note)
  await btn('保存补证').click()
  await d.waitForState((s) => !s.task && s.file.evidence.some((e) => e.op === 'manual'))
  const manualEntry = (await d.snapshot()).file.evidence.find((e) => e.op === 'manual')
  const atEntry = await page.evaluate(
    async ([id, ref]) => JSON.parse(await window.kda.raw(id, ref)).receivedAt,
    [one.file.id, manualEntry.id]
  )
  assert.deepEqual(atEntry, { epoch: 1, opening: one.file.samples[0].open.ref, version: 1 })
  await idleToast()
  await page.locator('.trial-list .ref').first().click()
  await page.getByPlaceholder('在完整原文中查找').fill('分段查找唯一锚点')
  await page.locator('mark').waitFor()
  await screen('long-record')
  await btn('下一段').click()
  await close()
  await nav('symbols')
  assert.match(await test('key-coverage').innerText(), /0 \/ 2 已匹配/)
  await btn('只看关键模块').click()
  assert.equal(await page.getByLabel('符号状态').inputValue(), 'key')
  await btn('恢复全部').click()
  assert.match(await test('pdb-choice-scope').innerText(),/所在目录.*样本 A/)
  await screen('symbols-native')
  await nav('overview')
  await page.getByLabel('调查问题').fill('帮我继续检查其他线程')
  await test('send').click()
  const follow = await d.waitForState((s) => s.file.turns.length && !s.task)
  assert(follow.file.evidence.some((e) => e.op === 'threads' && e.source === 'dbgeng'))
  await screen('deep-local')
  await btn('只读工具').first().click()
  await page.getByLabel('检查动作').selectOption('lookup')
  await btn('执行查询').click()
  await test('raw-content').waitFor()
  const lookup = (await d.snapshot()).file.evidence.findLast((e) => e.op === 'lookup')
  assert.equal(lookup?.coverage, 'failed')
  assert.match(await page.locator('dialog[open]').innerText(), new RegExp(lookup.id))
  await page.locator('.toast.bad').waitFor()
  const context = await test('lookup-context').innerText()
  for (const part of ['样本 A', 'ntoskrnl.exe', '_IRP.Tail.Overlay.CurrentStackLocation', '第 1 代']) assert(context.includes(part), part)
  await screen('tool-failure')
  await idleToast()
  const beforeLookupJump = (await d.snapshot()).file.evidence.length
  await test('lookup-symbols').click()
  await test('pdb-identity').waitFor()
  assert.match(await page.locator('dialog[open]').innerText(), /ntoskrnl\.exe/i)
  const returned = (await d.snapshot()).file.evidence
  assert.equal(returned.length, beforeLookupJump)
  assert.equal(returned.find((e) => e.id === lookup.id).coverage, 'failed')
  await close()
  await drag([trials[1].path, trials[2].path])
  await btn('追加到当前案件').click()
  const three = await d.waitForState((s) => s.file.samples.length === 3 && !s.task)
  assert.equal(three.file.judgments.at(-1).pairs.find((p) => p.left === 'A' && p.right === 'C').kind, 'duplicate')
  await test('select-A').click()
  await btn('WinDbg 接管').click()
  await checkManual(three.file.samples[0])
  await page.getByLabel('记录标题').fill('仅样本 A 的核对标题')
  await page.getByLabel('关联样本').selectOption('B')
  await checkManual(three.file.samples[1])
  assert.notEqual(await page.getByLabel('记录标题').inputValue(),'仅样本 A 的核对标题')
  const argsB = three.file.samples[1].open.value.args
  assert.deepEqual(await page.locator('.manual-checks input').evaluateAll((items) => items.map(x => x.value)), [
    '.bugcheck', 'lm', 'kv', '!irp 0x' + BigInt(argsB[3]).toString(16), '!devstack 0x' + BigInt(argsB[1]).toString(16)
  ])
  await page.getByLabel('关联样本').selectOption('A')
  assert.equal(await page.getByLabel('记录标题').inputValue(),'仅样本 A 的核对标题')
  await checkManual(three.file.samples[0])
  await close()
  await nav('compare')
  assert.deepEqual(await test('pair-identities').locator('code').allTextContents(), [
    trials[0].hash,
    trials[2].hash
  ])
  await screen('native-comparison')
  await btn('切换到非重复样本').click()
  assert.notEqual(await page.locator('.pair-picker .selected span').first().innerText(), 'A / C')
  await nav('overview')
  await test('select-B').click()
  const pages = test('parameter-pages')
  await pages.waitFor()
  assert.match(await pages.innerText(), /PDO · 可读/)
  assert.match(await pages.innerText(), /IRP · 可读/)
  assert.match(await pages.innerText(), /尚未解析对象布局/)
  await pages.evaluate((el) => el.scrollIntoView({ block: 'center' }))
  await screen('parameter-loss')
  await pages.locator('.ref').click()
  await test('raw-content').waitFor()
  assert.match(await test('raw-content').innerText(), /parameterPages/)
  await close()
  await nav('symbols')
  await btn('微软公共符号').click()
  await test('deny').waitFor()
  assert.ok(['pdb', 'image'].includes((await d.snapshot()).preview?.kind))
  assert.match(await test('symbol-scope').innerText(), /样本 B · 第 1 代 · 微软公/)
  assert.doesNotMatch(await page.locator('.consent-text').innerText(), /epoch|target/)
  assert.match(await test('symbol-request').innerText(),/ntoskrnl\.exe\/C90790D61047000\/ntoskrnl\.exe/i)
  assert.equal(await test('consent').innerText(),'仅查询标识')
  await screen('symbols-permission')
  await test('deny').click()
  await idle()
  await idleToast()
  for (let i = 0; i < 88; i++) {
    const response = await d.send({
      op: 'manual',
      entry: { sample: 'B', title: '压力回填 ' + (i + 1), text: '本地生成的观察 ' + i }
    })
    assert(response.ok)
  }
  await nav('records')
  const more = page.getByRole('button', { name: /加载后续记录/ })
  await more.click()
  assert((await page.locator('.record').count()) > 80)
  await page.getByLabel('搜索记录').fill('压力回填 88')
  await page.locator('.record').first().click()
  await test('raw-content').waitFor()
  assert((await test('raw-content').innerText()).includes('本地生成的观察 87'))
  await close()
  result('原生读盘 · 异常输入、实际拖放、单案追问、联查查重、手工长文与分页')
  await key('Control+n')
  await test('home').waitFor()
  await openDemo('counterexample')
  await test('settings').click()
  await screen('settings')
  await test('setting-runtime').click()
  await screen('runtime')
  await test('setting-model').click()
  const { profile } = mock
  await test('provider').selectOption('ollama')
  assert.equal(await test('model-protocol').inputValue(), 'ollama')
  assert.equal(await test('endpoint').inputValue(), 'http://127.0.0.1:11434')
  await screen('settings-ollama')
  await test('model-protocol').selectOption('chat')
  assert.equal(await test('endpoint').inputValue(), 'http://127.0.0.1:11434/v1')
  await test('model-protocol').selectOption('ollama')
  assert.equal(await test('endpoint').inputValue(), 'http://127.0.0.1:11434')
  await test('provider').selectOption(profile.provider)
  assert.equal(await test('model-protocol').locator('option[value=ollama]').count(), 0)
  await test('endpoint').fill(profile.baseUrl)
  await test('model-name').fill(profile.model)
  await page
    .locator('select')
    .filter({ has: page.locator('option[value="responses"]') })
    .selectOption('chat')
  await test('api-key').fill(profile.apiKey)
  await test('save-model').click()
  await page.waitForFunction(async () => (await window.kda.settings()).keyState === 'memory')
  assert.equal(mock.probes.length, 0)
  await idleToast()
  await test('probe').click()
  await test('consent').waitFor()
  assert.equal(mock.probes.length, 0)
  await test('consent').click()
  await page.locator('.probe-results').waitFor()
  assert.equal(mock.probes.length, 3)
  await idleToast()
  await close()
  await btn('使用已测试的模型').click()
  await page.getByLabel('提问范围').selectOption('BC')
  const secretText = '合成提问 · 请反驳共同缺陷意见 本行不应上传'
  await page.getByLabel('调查问题').fill(secretText)
  await test('send').click()
  await text('本案模型授权').waitFor()
  assert.equal(await test('grant-destination').locator('code').innerText(), profile.baseUrl)
  assert.match(await test('grant-destination').innerText(), /回环服务[\s\S]*仍可能向外转发/)
  await text('Chat Completions · ' + profile.model).waitFor()
  await screen('grant')
  await page.getByRole('button', { name: '查看完整请求' }).click()
  await test('consent').waitFor()
  assert.equal(mock.requests.length, 0)
  const preview = await page.locator('.consent-text').textContent()
  assert.deepEqual(
    JSON.parse(JSON.parse(preview).messages.at(-1).content).samples.map((s) => s.sample),
    ['B', 'C']
  )
  const policyText = await test('consent-policy').innerText()
  assert.match(policyText, /后续请求可自动发送/)
  assert.match(policyText, /本案上限 6 次/)
  assert.match(policyText, /8 小时内有效/)
  assert.equal(await test('consent').innerText(), '授权并发送')
  assert(!preview.includes('本行不应上传') && !preview.includes('AsterFlt') && !preview.includes(profile.apiKey))
  await screen('permission')
  await test('consent').click()
  const investigation = await d.waitForState((s) => s.file.turns.length && !s.task)
  assert.equal(mock.requests.length, 3)
  assert.equal(mock.requests[0].body, preview)
  assert.equal(pair(investigation.file).kind, 'separate')
  assert.deepEqual(investigation.file.grant.scope, ['B', 'C'])
  assert.equal(investigation.file.turns[0].scope, 'BC')
  for (const r of mock.requests) {
    const body = JSON.parse(JSON.parse(r.body).messages.at(-1).content)
    assert.deepEqual(
      body.samples.map((s) => s.sample),
      ['B', 'C']
    )
    assert.deepEqual(
      body.pairs.map((p) => p.pair),
      ['BC']
    )
    assert.ok(body.choices.every((c) => c.actions.every((a) => a.sample !== 'A')))
  }
  assert.equal(investigation.file.turns[0].actions, 2)
  assert(mock.requests.every((x) => !x.body.includes('本行不应上传') && !x.body.includes('AsterFlt')))
  await page.locator('.model-note').waitFor()
  const discrepancy = test('claim-review')
  assert.match(await discrepancy.innerText(), /可能不符 · 模型未引/)
  assert.deepEqual(
    investigation.file.turns[0].modelChecks.map((row) => [row.sample, row.cited, row.mismatch]),
    [
      ['B', true, false],
      ['C', false, true]
    ]
  )
  assert(investigation.file.turns[0].localRefs.includes(investigation.file.samples[2].waits.ref))
  await discrepancy.evaluate((el) => el.scrollIntoView({ block: 'center' }))
  await screen('model-result')
  await page.getByLabel('提问范围').selectOption('AC')
  await page.getByLabel('调查问题').fill('换成另外一对，会超出上次授权吗？')
  await test('send').click()
  await text('本案模型授权').waitFor()
  assert.equal(mock.requests.length, 3)
  await close()
  await page.getByLabel('调查问题').clear()
  await page.getByLabel('提问范围').selectOption('BC')
  await test('settings').click()
  await test('setting-privacy').click()
  await screen('privacy')
  await btn('撤销本案授权').click()
  await d.waitForState((s) => !s.file.grant)
  await test('setting-model').click()
  await page.locator('.probe-results').waitFor()
  await idleToast()
  mock.disconnect()
  await test('probe').click()
  await test('consent').click()
  await page.locator('.toast.bad').waitFor()
  await idle()
  assert.equal((await d.settings()).capabilities, null)
  await page.locator('.probe-results').waitFor({ state: 'hidden' })
  await test('probe-state')
    .getByText('测试失败', { exact: true })
    .or(test('probe-state').filter({ hasText: '测试失败' }))
    .first()
    .waitFor()
  await screen('probe-failure')
  await idleToast()
  // 末尾斜线仍会规范化为同一地址，界面承诺的移除必须真实发生。
  await test('endpoint').fill(profile.baseUrl + '/')
  await page.getByText(/服务地址已变/).waitFor()
  await test('save-model').click()
  await page.waitForFunction(async () => (await window.kda.settings()).keyState === 'none')
  await idleToast()
  assert.equal(mock.requests.length, 3)
  await close()
  await idleToast()
  assert.deepEqual(mock.failures, [])
  result('受控回环 · 真实 HTTP 探测、案件授权、预览字节、两步补查、撤销、连接失败与移除密钥')
  await resize(1280, 720)
  await nav('compare')
  await screen('medium-compare')
  await btn('切换至浅色').click()
  await nav('overview')
  await screen('overview-light')
  await nav('graph')
  await page.mouse.move(12, 9)
  await screen('graph-light')
  await btn('切换至深色').click()
  await resize(1080, 660)
  await nav('overview')
  await screen('compact')
  await nav('symbols')
  await screen('compact-symbols')
  await resize(860, 580)
  await screen('minimum')
  await key('Control+k')
  await screen('palette')
  await close()
  await resize(1440, 900)
  await key('Control+n')
  await test('home').waitFor()
  await drag([trials[4].path])
  const origin = await d.waitForState((s) => s.file?.samples[0].fault?.value.access && !s.task)
  assert.ok(!origin.file.samples[0].fault.value.detailed)
  const sourceSample = origin.file.samples[0]
  const sourceModule = sourceSample.modules.find((m) => m.id === sourceSample.fault.value.moduleId)
  const sceneRva = BigInt(sourceSample.fault.value.ip) - BigInt(sourceModule.base)
  assert((await test('scene-location').innerText()).includes(sourceModule.name + ' + 0x' + sceneRva.toString(16)))
  assert.equal(await test('scene-location').locator('.ref').first().innerText(),sourceSample.moduleRefs[sourceModule.id])
  await test('scene-faultDetails').click()
  const deep = await d.waitForState((s) => s.file?.samples[0].fault?.value.detailed && !s.task)
  const access = deep.file.samples[0].fault
  assert.equal(access.value.module, 'ExampleIO.sys')
  assert.equal(access.value.targetModuleId, 'm0')
  assert.ok(
    deep.file.evidence.find((e) => e.id === access.ref && e.op === 'faultDetails' && e.source === 'dbgeng')
  )
  const shown = test('access-result')
  await shown.evaluate((el) => el.scrollIntoView({ block: 'center' }))
  await idleToast()
  await screen('operation-fault')
  assert.match(await shown.innerText(), /ntoskrnl\.exe/)
  await shown.getByRole('button', { name: access.ref, exact: false }).first().click()
  await test('raw-content').waitFor()
  assert.match(await test('raw-content').innerText(), /targetMapping/)
  await close()
  await nav('graph')
  await screen('operation-graph')
  result('真实 DbgEng · 0x7E 从指令位置补查访问目标，核对原始字节与图谱')
  await key('Control+n')
  await test('home').waitFor()
  await drag([trials[8].path])
  await d.waitForState((s) => s.file?.samples[0]?.fault?.value.accessStatus === 'missing_parameters' && !s.task)
  const missingAccess = test('access-missing')
  assert.match(await missingAccess.innerText(), /访问类型和目标未核实/)
  await missingAccess.evaluate((el) => el.scrollIntoView({ block: 'center' }))
  await screen('operation-missing')
  await key('Control+n')
  await test('home').waitFor()
  await drag([trials[9].path])
  const zero = await d.waitForState((s) => s.file?.samples[0]?.fault?.value.nullExecution && !s.task)
  assert.equal(zero.file.judgments.at(-1).findings[0].candidates.length, 0)
  assert.match(await page.locator('.finding-header .lead').innerText(), /零地址执行/)
  await screen('operation-execute-zero')
  await nav('graph')
  assert.match(await page.locator('body').innerText(), /零地址执行/)
  await screen('graph-execute-zero')
  result('异常核验 · 有效的零地址执行和访问参数缺失分别呈现，均未推测调用方')
  await key('Control+n')
  await test('home').waitFor()
  await drag([trials[10].path])
  await d.waitForState((s) => s.file?.samples[0]?.open?.value.code === 0x141 && !s.task)
  assert.match(await page.locator('.finding-header').innerText(), /实时转储/)
  assert.equal(await page.locator('.candidate-title').count(), 0)
  await screen('live-snapshot')
  await test('report').click()
  assert.match(await test('summary').innerText(), /内核实时转储调查/)
  assert.doesNotMatch(await test('summary').innerText(), /内核崩溃调查|无法继续运行/)
  await close()
  result('实时转储专用码 · 0x141 未按蓝屏归责，缺陷摘要保留采集边界')
  await key('Control+n')
  await test('start-lab').click()
  const lab = await d.waitForState((s) => s.file?.lab === 'access-v1' && !s.task)
  assert.equal(lab.file.samples.length, 2)
  assert(lab.file.samples.every((s) => s.open.value.code === 0x7e && !s.fault.value.detailed))
  assert(!lab.file.evidence.some((e) => e.source === 'replay'))
  await screen('lab-initial')
  const tracking = 'KDA-' + lab.file.id.slice(0, 13).replace('-', '').toUpperCase()
  await test('history').click()
  await page.getByLabel('搜索历史案件').fill(tracking.toLowerCase() + ' E001')
  const historyHit = page.locator('dialog .case-link')
  assert.equal(await historyHit.count(), 1)
  assert((await historyHit.innerText()).includes(tracking))
  await screen('handoff-search')
  await historyHit.click()
  await test('raw-content').waitFor()
  assert.match(await page.locator('dialog[open]').innerText(), /E001/)
  await close()
  await key('Control+n')
  await test('home').waitFor()
  await page.locator('.case-link').filter({ hasText: lab.file.title }).click()
  await d.waitForState((s) => !s.task && s.file?.id === lab.file.id)
  await btn('补查访问目标').click()
  const live = await d.waitForState((s) => s.file?.turns.length === 1 && !s.task)
  assert.deepEqual(
    live.file.samples.map((s) => s.fault.value.targetClass),
    ['kernel', 'zero']
  )
  const probes = live.file.evidence
    .slice(lab.file.evidence.length)
    .filter((e) => e.source === 'dbgeng' && e.op === 'faultDetails')
  assert.deepEqual(probes.map((e) => e.target).sort(), ['A', 'B'])
  assert.equal(live.file.turns[0].actions, 2, '定向核实已完成，不应继续枚举无关线程')
  assert.equal(live.file.sends.length, 0)
  assert(live.file.judgments.at(-1).pairs[0].conflicts.some((c) => c.includes('访问目标')))
  await screen('lab-investigation')
  await nav('compare')
  await page.getByLabel('仅显示差异').check()
  await screen('lab-differences')
  await page.getByLabel('调查问题').fill('为什么是 ntoskrnl.exe，它是受害者吗？')
  await test('send').click()
  const named = await d.waitForState((s) => s.file.turns.length === 2 && !s.task)
  assert.match(named.file.turns.at(-1).answer, /ntoskrnl\.exe/)
  assert.match(named.file.turns.at(-1).answer, /目标/)
  assert(!named.file.sends.length)
  await screen('named-investigation')
  await test('report').click()
  assert.match(await test('summary').innerText(), /^【实读演练】.*合成转储/)
  assert.match(await test('summary').innerText(), /地址类别不同/)
  await close()
  await nav('symbols')
  assert.equal(await btn('微软公共符号').count(), 0)
  await nav('graph')
  await screen('lab-graph')
  await key('Control+n')
  await test('home').waitFor()
  await page.getByTitle('移除案件 ' + lab.file.title).click()
  await btn('确认移除').click()
  await d.waitForState((s) => !s.task && !s.history.some((row) => row.id === lab.file.id))
  result('实读演练 · 本机生成、重开、两次真实补查、可解释差异、标记报告和演练移除')
  for (const [scenario, peer] of [
    ['peer-1-v1', 'B'],
    ['peer-2-v1', 'C'],
    ['peer-3-v1', null]
  ]) {
    await idleToast()
    await page.getByLabel('合成实读场景').selectOption(scenario)
    if (peer === 'B') {
      await test('start-lab').scrollIntoViewIfNeeded()
      await screen('peer-launch')
    }
    await test('start-lab').click()
    const initial = await d.waitForState((s) => s.file?.lab === scenario && !s.task)
    assert.equal(initial.file.samples.length, 3)
    await test('peer-from-a').click()
    const group = await d.waitForState((s) => s.file?.turns.length === 1 && !s.task)
    const query = group.file.turns[0]
    assert.deepEqual(
      query.steps.map((st) => st.sample),
      peer ? ['A', peer] : ['A']
    )
    assert(query.steps.every((st) => st.source === 'new' && st.action.op === 'faultDetails'))
    await test('completed-turn').waitFor()
    if (peer) {
      const panel = test('position-check')
      await panel.waitFor()
      const value = await panel.innerText()
      assert.match(value, peer === 'B' ? /RVA 0x12000/ : /低地址 0x0/)
      assert.match(value,peer==='B'?/ntoskrnl\.exe/i:/ExampleIO\.sys/)
      assert.equal(await test('peer-from-a').count(),0)
      assert.match(await page.locator('.finding-header').innerText(),new RegExp('归并建议 · A / '+peer))
      await screen(peer === 'B' ? 'peer-alignment' : 'peer-zero')
      if (peer === 'B') {
        await panel.locator('.ref').first().click()
        await test('raw-content').waitFor()
        assert.match(await test('raw-content').innerText(), /targetMapping/)
        await close()
        await resize(1110, 670)
        await screen('peer-narrow')
        await resize(1440, 900)
      }
      await btn('并排查看 A / ' + peer).click()
      assert.equal(await page.locator('.pair-picker .selected span').first().innerText(), 'A / ' + peer)
      assert.equal(await page.getByLabel('提问范围').inputValue(), 'A' + peer)
      await nav('overview')
      await test('select-' + peer).click()
      await btn('全案找对照').click()
      await page.waitForFunction(
        (id) => document.querySelector('textarea[aria-label="调查问题"]')?.value.includes('样本 ' + id),
        peer
      )
      assert.equal(await page.getByLabel('提问范围').inputValue(), 'all')
      assert.equal(await test('completed-turn').count(), 1)
      await page.getByLabel('调查问题').fill('')
    } else {
      assert.match(await test('completed-turn').innerText(), /停止定向补查/)
      assert.equal(await test('position-check').count(), 0)
      assert.match(await test('position-stop').innerText(),/停止定向补查/)
      assert.equal(await test('position-stop').locator('.ref').innerText(),group.file.samples[0].fault.ref)
      await screen('peer-stop')
    }
    await key('Control+n')
    await test('home').waitFor()
    await page.getByTitle('移除案件 ' + group.file.title).click()
    await btn('确认移除').click()
    await d.waitForState((s) => !s.task && !s.history.some((row) => row.id === group.file.id))
  }
  result('三样本实读 · 映像选 B、低地址选 C、无区分线索不补查，与真实记录和选定样本对一致')
  {
    await idleToast()
    await page.getByLabel('合成实读场景').selectOption('page-io-v1')
    await test('start-lab').click()
    const pages = await d.waitForState((s) => s.file?.lab === 'page-io-v1' && !s.task)
    assert.equal(pages.file.samples.length, 2)
    assert(pages.file.samples.every((s) => s.fault.value.inPageStatus === 'available' && !s.fault.value.ioStatus))
    assert.match(await page.locator('.finding-header').innerText(), /下层 I\/O 状态尚未核齐/)
    await test('io-review').click()
    const answered = await d.waitForState((s) => !s.task && s.file?.turns.length === 1)
    assert.deepEqual(answered.file.samples.map((s) => s.fault.value.ioStatus), ['0xc00000b5','0xc0000185'])
    assert.equal(answered.file.turns[0].actions, 2)
    assert.equal(answered.file.sends.length, 0)
    assert.match(await test('completed-turn').innerText(), /STATUS_IO_TIMEOUT/)
    const proof = test('pair-proof')
    assert.match(await proof.innerText(),/0xc00000b5[\s\S]*0xc0000185/i)
    assert.deepEqual(await proof.locator('.ref').allTextContents(),answered.file.samples.map(s=>s.fault.ref))
    await proof.locator('.ref').last().click()
    await test('raw-content').waitFor()
    assert.match(await test('raw-content').innerText(),/0xc0000185/i)
    await close()
    await screen('paging-review')
    await nav('compare')
    await page.getByLabel('仅显示差异').check()
    const compareIO = await page.locator('.matrix-wrap').innerText()
    assert.match(compareIO, /下层 I\/O 状态/)
    assert.match(compareIO, /0xc0000185/i)
    await screen('paging-compare')
    await test('report').click()
    assert.match(await test('summary').innerText(), /下层 I\/O 状态不同/)
    await close()
    await nav('overview')
    await test('select-A').click()
    await test('page-io-result').scrollIntoViewIfNeeded()
    assert.match(await test('page-io-result').innerText(), /STATUS_IO_TIMEOUT/)
    assert.equal(await btn('全案找对照').count(),0)
    await nav('graph')
    await btn('展开细节').click()
    await page.locator('[data-node="graph-A-page-io"]').click()
    assert.match(await page.locator('.inspect-data').innerText(), /STATUS_IO_TIMEOUT/)
    await page.locator('.inspect-data button.ref').last().click()
    await test('raw-content').waitFor()
    assert.match(await test('raw-content').innerText(), /"ioStatus"/)
    await close()
    await key('Control+n')
    await test('home').waitFor()
    await page.locator('.case-link').filter({ hasText: pages.file.title }).first().click()
    const reopened = await d.waitForState((s) => !s.task && s.file?.id === pages.file.id)
    assert.equal(reopened.file.samples[1].fault.value.ioCategory, 'device_error')
    await key('Control+n')
    await test('home').waitFor()
    await page.getByTitle('移除案件 ' + pages.file.title).click()
    await btn('确认移除').click()
    await d.waitForState((s) => !s.task && !s.history.some((row) => row.id === pages.file.id))
    result('调入失败 · 实读两份同位置同目标记录，补查第三槽、原文与假设、差异比较、摘要和历史恢复')
  }
  // 补零文件只用于核验分块读取，不能用于评估真实转储的吞吐量。
  await page.evaluate(() => {
    const watch = new MutationObserver(() => {
      const stop = document.querySelector('button.stop-task')
      if (!stop?.textContent.includes('停止核对')) return
      watch.disconnect()
      stop.click()
    })
    watch.observe(document.body, { subtree: true, childList: true, characterData: true })
  })
  await drag([trials[7].path])
  const stopped = await d.waitForState((s) => s.file?.samples[0]?.file.name === '合成 · 分块核验.dmp' && !s.task)
  const loaded = stopped.file.samples[0]
  assert.ok(loaded.open)
  assert(!loaded.file.sha256 && ['ready', 'partial'].includes(loaded.status))
  assert.equal(stopped.file.evidence.at(-1).coverage, 'cancelled')
  await idleToast()
  await screen('fingerprint-stopped')
  await test('fingerprint-A').click()
  const verified = await d.waitForState((s) => s.file.samples[0].file.sha256 && !s.task)
  assert.equal(verified.file.samples[0].file.sha256, trials[7].hash)
  assert.equal(verified.file.samples[0].open.ref, loaded.open.ref)
  assert.deepEqual(
    verified.file.evidence.slice(stopped.file.evidence.length).map((e) => e.op),
    ['hash']
  )
  assert.equal(await test('fingerprint-A').count(), 0)
  await key('Control+n')
  await test('home').waitFor()
  await idleToast()
  result('文件核验 · 转储尾部补零到 96 MiB，停止核对后从实窗补算，未覆盖初查')
  if (process.argv.includes('--public-cache')) {
    // 不发起下载。仅允许用已固定摘要的公开缓存与 NuGet 原件。
    await key('Control+n')
    await test('home').waitFor()
    const cache = resolve('.tmp/v2-public-22621')
    const verify = (file, expected) => {
      assert(lstatSync(file).isFile() && realpathSync.native(file).toLowerCase() === file.toLowerCase())
      assert.equal(hash(readFileSync(file)).toUpperCase(), expected)
    }
    verify(
      join(cache, 'ntoskrnl.exe', 'C90790D61047000', 'ntoskrnl.exe'),
      '945B23DBE1C67BB89DD9ED1428D1779D31857C92803696642DE5BB921C0CC9F8'
    )
    verify(
      join(cache, 'ntkrnlmp.pdb', 'EE6818EBC82F1F08BA8EBB2FD12196C01', 'ntkrnlmp.pdb'),
      '5B55C36B3BB0E17C6B710636EF8B4C8EC315CAF3588FD8BBA65AC93BB59D23E3'
    )
    if (archive) {
      const pkg = resolve('.native-cache/Microsoft.Debugging.Platform.DbgEng.20260319.1511.0.nupkg')
      verify(pkg, '875678516F9CEED4A1C8B9B106D165106FCAA38723AD7C584C47B95B231600DE')
      await test('settings').click()
      await test('setting-runtime').click()
      await d.queueOpen([pkg])
      await btn('选择离线包').click()
      await test('consent').waitFor()
      assert(await test('consent').isDisabled())
      await screen('offline-component')
      await page.getByRole('switch', { name: /已阅读条款/ }).click()
      await test('consent').click()
      await d.waitForState((s) => s.dia && !s.task)
      await close()
      await idleToast()
    }
    await drag([trials[1].path, trials[5].path])
    await d.waitForState((s) => s.file?.samples.length === 2 && !s.task)
    await nav('symbols')
    for (const key of ['A', 'B']) {
      await test('select-' + key).click()
      if (key === 'A') {
        await d.queueOpen([cache])
        await btn('添加目录').click()
      } else {
        await page.locator('.root-choices summary').click()
        await btn('复用到 B').click()
        await test('deny').waitFor()
        assert.match(await test('symbol-scope').innerText(), /样本 B · 第 1 代 · 本机目录/)
        assert.equal(await page.locator('.consent-text').innerText(), cache)
        await test('deny').click()
        await idle()
        assert.deepEqual((await d.snapshot()).file.samples[1].roots, [])
        await btn('复用到 B').click()
        await test('consent').waitFor()
        await screen('reuse-directory')
        await test('consent').click()
      }
      await d.waitForState(
        (s) => s.file.samples.find((x) => x.id === key).modules[0]?.symbolState === 'matched' && !s.task
      )
      await idleToast()
    }
    assert.equal(
      (await d.snapshot()).file.evidence.filter((e) => e.op === 'root-consent' && e.target === 'B').length,
      1
    )
    await page.locator('.env-title').click()
    await page.locator('.symbol-change summary').click()
    assert.match(await test('key-coverage').innerText(), /1 \/ 2 已匹配/)
    assert.match(await test('module-m1').innerText(), /缺目标标识/)
    await screen('symbol-change')
    await nav('versions')
    await test('diff-v1').click()
    await test('revision-diff').waitFor()
    assert.match(await page.locator('.diff-symbols').innerText(), /A[\s\S]*已匹配[\s\S]*B[\s\S]*已匹配/)
    await screen('symbol-version')
    await close()
    const samePath = (await d.snapshot()).file
    assert.equal(samePath.judgments.at(-1).pairs[0].kind, 'similar')
    assert.ok(samePath.samples.every((s) => !s.power.value.detailed))
    await nav('overview')
    await test('select-all').click()
    await page.getByLabel('调查问题').fill('比较共同机制，检查电源操作是否相同')
    await test('send').click()
    const changed = await d.waitForState((s) => s.file.turns.length > 0 && !s.task)
    assert.equal(changed.file.judgments.at(-1).pairs[0].kind, 'unknown')
    assert.equal(
      changed.file.evidence
        .slice(samePath.evidence.length)
        .filter((x) => x.op === 'powerDetails' && x.source === 'dbgeng').length,
      2
    )
    assert.match(await page.locator('.finding-header .lead').innerText(), /A 为 D3，B 为 D0/)
    await screen('operation-change')
    await nav('compare')
    const row = page.locator('tbody tr').filter({ hasText: '目标状态' })
    await row.scrollIntoViewIfNeeded()
    assert.match(await row.innerText(), /D3[\s\S]*D0/)
    await screen('operation-compare')
    await nav('overview')
    await test('select-A').click()
    await page.locator('.object-list summary').click()
    assert.match(await test('power-proof').innerText(), /PDO.*印证/)
    await page
      .locator('.irp-layer')
      .first()
      .evaluate((el) => el.scrollIntoView({ block: 'center' }))
    await screen('operation-power')
    await btn('WinDbg 接管').click()
    const field = page.locator('dialog textarea')
    await field.fill('合成用户核对 · 当前交接需要撤回')
    await page.getByLabel('为本次 IRP 交接标注方向').selectOption('queued')
    await page.getByLabel('本次请求所在栈层').selectOption({ index: 1 })
    await page.getByRole('textbox', { name: '操作阶段', exact: true }).fill('合成请求')
    await btn('保存补证').click()
    const marked = await d.waitForState((s) => !s.task && s.file.samples[0].waits?.value.state === 'queued')
    const oldMark = marked.file.samples[0].waits
    await test('review-handoff-A').click()
    assert((await test('manual-handoff').innerText()).includes(oldMark.ref))
    const draft = '尚未提交的合成补证草稿'
    await field.fill(draft)
    await test('withdraw-handoff').click()
    assert(await btn('保存补证').isDisabled())
    await btn('保留标注').click()
    assert.equal((await d.snapshot()).file.evidence.length, marked.file.evidence.length)
    await test('withdraw-handoff').click()
    await test('confirm-withdraw-handoff').click()
    await test('withdrawn-handoff').waitFor()
    const cleared = await d.waitForState((s) => !s.task && s.file.samples[0].waits?.value.state === 'unknown')
    const replacement = cleared.file.samples[0].waits
    assert.equal(cleared.file.evidence.find((e) => e.id === replacement.ref).replaces, oldMark.ref)
    const receipt = await d.raw(cleared.file.id, replacement.ref)
    assert.equal(JSON.parse(receipt).withdrawn.ref, oldMark.ref)
    assert(!receipt.includes(draft))
    assert.equal(await field.inputValue(), draft)
    const withdrawal = await test('withdrawn-handoff').innerText()
    assert(withdrawal.includes(oldMark.ref) && withdrawal.includes(replacement.ref))
    await close()
    assert.equal(await test('review-handoff-A').count(), 0)
    assert((await page.locator('.trial-list').innerText()).includes('历史标注 · 后续见 ' + replacement.ref))
    await screen('handoff-withdrawn')
    result('人工交接 · 取消、确认撤回、独立记录和未提交草稿分离')
    await key('Control+n')
    await test('home').waitFor()
    await drag([trials[6].path])
    await d.waitForState((s) => s.file?.samples[0]?.power?.value.subtype === 4 && !s.task)
    assert.match(await test('power-proof').innerText(), /对象待核/)
    assert.match(await page.locator('.facts-grid').innerText(), /0x258\s*600 秒[\s\S]*持锁线程指针/)
    await btn('WinDbg 接管').click()
    assert.match(await page.getByLabel('第 4 条命令').inputValue(), /^!thread 0x[0-9a-f]{16}$/)
    assert.equal(await page.locator('.manual-checks input').count(), 4)
    await close()
    await test('power-proof').evaluate((el) => el.scrollIntoView({ block: 'center' }))
    await screen('pnp-unverified')
    await nav('symbols')
    await d.queueOpen([cache])
    await btn('添加目录').click()
    await d.waitForState((s) => s.file.samples[0].modules[0]?.symbolState === 'matched' && !s.task)
    await nav('overview')
    await test('scene-powerDetails').click()
    await d.waitForState((s) => s.file.samples[0].power?.value.detailed && !s.task)
    assert.match(await test('power-proof').innerText(), /已核验.*线程对象/)
    await page.locator('.check-fact').evaluate((el) => el.scrollIntoView({ block: 'center' }))
    assert.match(await page.locator('.check-fact').innerText(), /等待原因码 7/)
    const pnp = (await d.snapshot()).file.samples[0]
    const holding = pnp.stacks.find((st) => st.value.threadId === pnp.power.value.threadId)
    assert(holding?.value.frames.length)
    assert.match(await page.locator('.stack-picker .selected').innerText(), /PnP 持锁线程/)
    assert.equal(await page.locator('.stack-picker .ref').innerText(), holding.ref)
    await btn('栈指针与返回地址').click()
    assert.match(await page.locator('.stack-addresses').first().innerText(), /SP 0x.*返回地址/)
    await idleToast()
    await screen('operation-pnp')
    await btn('枚举线程').click()
    const withThreads = await d.waitForState((s) => s.file.samples[0]?.threads && !s.task)
    const ids = withThreads.file.samples[0].threads.value.threads
    assert.ok(ids.length)
    const filterThreads = page.getByLabel('筛选已读线程')
    await filterThreads.fill(ids[0].address)
    assert.equal(await page.locator('.thread-row').count(), 1)
    await filterThreads.clear()
    assert.equal(await page.locator('.thread-row').count(), ids.length)
    await filterThreads.evaluate((e) => e.scrollIntoView({ block: 'center' }))
    await idleToast()
    await screen('thread-objects')
    result('公开缓存 · 0x9F 电源动作改变跨样本判断，PnP 持锁线程仅解释已验证的等待状态')
  }
  assert.deepEqual(d.errors, [])
  assert.deepEqual(links, [], '渲染页面不应有外部网络请求')
  result('窗口 · 1440×900、1280×720、1080×660、905×625、860×580，渲染页未发起外部请求')
}
try {
  for (const scale of [1, 1.25, 1.5]) {
    const d = await launchDesktop(root, { archive, scale })
    try {
      await check(d, scale)
    } catch (error) {
      console.error('未处理异常', d.errors)
      for (const f of d.page.frames()) {
        console.error(
          '状态',
          await f
            .evaluate(() => {
              const el = document.querySelector('iframe') ?? document.querySelector('main') ?? document.body
              return [
                document.visibilityState,
                innerWidth,
                innerHeight,
                el.clientWidth,
                el.clientHeight,
                getComputedStyle(el).visibility,
                document.querySelector('dialog[open]')?.ariaLabel,
                document.activeElement?.tagName,
                document.readyState,
                location.protocol,
                document.body.textContent?.includes('AsterFlt'),
                [document.documentElement, document.body, el].map((x) => [
                  x?.tagName,
                  x?.offsetWidth,
                  x?.offsetHeight,
                  getComputedStyle(x).display,
                  getComputedStyle(x).contentVisibility,
                  x.getBoundingClientRect().y
                ])
              ]
            })
            .catch(() => null)
        )
      }
      const failure = resolve('.tmp', 'ui-' + directory + '-' + Date.now() + '-failure.png')
      console.error('本次失败诊断', failure)
      const image = await d.page.screenshot().catch(() => null)
      if (image) writeFileSync(failure, image, { flag: 'wx' })
      throw error
    } finally {
      await d.close()
    }
  }
  for (const t of trials) assert.equal(hash(readFileSync(t.path)), t.hash)
  result('所有输入内容与导入前一致')
  report.complete = true
  console.log('真实截图 ' + report.screens.length + ' 张 · ' + directory)
} finally {
  writeFileSync(output('ui-results.json'), JSON.stringify(report, null, 2) + '\n')
  mock.close()
  await disposeDesktopRun(root)
}
