// 只打开 v2-ui 的默认合成报告。外部浏览器使用临时配置，禁止传入任意路径或 URL。
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright-core'

const args = process.argv.slice(2)
assert(args.length === 0 || (args.length === 1 && args[0] === '--archive'), '仅接受 --archive')
const artifact = args.length ? 'installer' : 'desktop'
let folder = realpathSync(new URL('../', import.meta.url))
for (const part of ['release', 'verification', artifact]) {
  folder = join(folder, part)
  assert(existsSync(folder), '请先运行同一版本的 v2-ui.mjs')
  assert(lstatSync(folder).isDirectory() && realpathSync.native(folder).toLowerCase() === folder.toLowerCase())
}
function pathFor(name) {
  assert.match(name, /^(?:example-report\.html|standalone-[\w-]+\.(?:png|json|html))$/)
  const path = join(folder, name)
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat) {
    assert(stat.isFile() && stat.nlink === 1 && realpathSync.native(path).toLowerCase() === path.toLowerCase())
  }
  return path
}
const digest = (bytes, encoding = 'hex') => createHash('sha256').update(bytes).digest(encoding)
const source = readFileSync(pathFor('example-report.html'))
const html = source.toString('utf8')
assert(html.includes('<title>合成回放 · 内核崩溃调查报告</title>') && html.includes('含合成回放材料'))
assert.match(html, /交接号 <span class="mono">KDA-[A-F0-9]{12}<\/span>/)
assert(html.includes('模块别名 · 隐藏系统与模块版本 · 隐藏复测原文') && html.trimEnd().endsWith('</html>'))
assert(
  !/<(?:script|iframe|object|embed|img|svg|link|base|form|audio|video)\b|\s(?:src|srcset|on\w+)=|@import|url\s*\(/i.test(
    html
  )
)
const css = html.match(/<style>([^<]+)<\/style>/)?.[1].replace(/\r\n?/g, '\n')
const policy = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/)?.[1]
assert(
  css &&
    policy ===
      "default-src 'none'; style-src 'sha256-" +
        digest(css, 'base64') +
        "'; script-src 'none'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"
)

const installed = [
  ['Chrome', 'C:/Program Files/Google/Chrome/Application/chrome.exe'],
  ['Edge', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'],
  ['Edge', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe']
].find(([, path]) => existsSync(path))
assert(installed, '未找到系统安装的 Chrome 或 Edge')
const report = {
  artifact,
  material: 'generated-only',
  source: 'example-report.html',
  sha256: digest(source),
  browser: installed[0],
  protocol: 'file:',
  context: { offline: true, serviceWorkers: 'block', javaScriptEnabled: false },
  screens: [],
  layouts: [],
  checks: [],
  blocked: 0,
  extraRequests: 0,
  browserErrors: 0,
  passed: false
}
function result(label) {
  report.checks.push(label)
  console.log('✔ ' + label)
}

async function inspect(page) {
  const metadata = await page.evaluate(() => {
    const all = (selector) => [...document.querySelectorAll(selector)]
    const ids = all('[id]').map((e) => e.id)
    const refs = all('a.ref')
    const rows = all('#evidence tbody tr')
    const sections = all('section').map((e) => '#' + e.id)
    const anchors = all('a')
    const metrics = all('.metrics b').map((e) => Number(e.textContent))
    const samples = all('.sample').length
    const trials = all('#experiments tbody tr').length
    const incomplete = rows.filter((tr) => !tr.querySelector('[data-label="覆盖情况"] .tag.ok')).length
    return {
      offline: !navigator.onLine,
      style:
        document.styleSheets.length === 1 &&
        document.styleSheets[0].cssRules.length > 0 &&
        getComputedStyle(document.querySelector('.metrics')).display === 'grid',
      unique: ids.length === new Set(ids).size,
      anchors: anchors.length,
      references: refs.length,
      evidence: rows.length,
      samples,
      trials,
      incomplete,
      targets: anchors.every((a) => {
        const href = a.getAttribute('href')
        return /^#[a-zA-Z0-9-]+$/.test(href) && document.getElementById(href.slice(1))
      }),
      citations:
        rows.every((tr) => /^E\d{3,}$/.test(tr.id) && tr.cells[0].textContent === tr.id) &&
        refs.every((a) => a.hash === '#' + a.textContent && rows.includes(document.getElementById(a.textContent))),
      nav:
        sections.length > 0 &&
        sections.join() ===
          all('nav a')
            .map((a) => a.hash)
            .join(),
      counts:
        metrics[0] === samples && metrics[1] === rows.length && metrics[2] === incomplete && metrics[3] === trials,
      columns: all('table').every((table) => {
        const heads = [...table.tHead.rows[0].cells]
        return [...table.tBodies[0].rows].every(
          (row) =>
            heads.length === row.cells.length &&
            heads.every((th, i) => th.scope === 'col' && th.textContent === row.cells[i].dataset.label)
        )
      })
    }
  })
  report.document = metadata
  for (const [name, ok] of Object.entries(metadata))
    if (typeof ok === 'boolean') assert(ok, '静态文档校验未通过 ' + name)
  assert.equal(metadata.samples, 3)
  assert(metadata.references > 0 && metadata.evidence > 0 && metadata.trials > 0)
  result('合成标识、匿名字段、内联 CSS 摘要、离线加载与目录有效，所有引用指向唯一证据行')

  async function capture(name) {
    const file = 'standalone-' + name + '.png'
    const bytes = await page.screenshot({ type: 'png' })
    writeFileSync(pathFor(file), bytes)
    report.screens.push({
      file,
      ...page.viewportSize(),
      sha256: digest(bytes)
    })
  }
  async function layout(width, height, mode = 'screen') {
    await page.setViewportSize({ width, height })
    const state = await page.evaluate(() => {
      const print = matchMedia('print').matches
      const compact = !print && innerWidth <= 720
      const styles = (s) => getComputedStyle(document.querySelector(s))
      const visible = [
        ...document.querySelectorAll(
          'main,header,footer,h1,h2,h3,p,section,article,table,td,td div,.ref,.tag,code,.next span'
        )
      ]
      const clipped = visible.filter((e) => {
        const { left, right } = e.getBoundingClientRect()
        return (
          left < -1 ||
          right > innerWidth + 1 ||
          (e.clientWidth && e.scrollWidth > e.clientWidth + 1) ||
          (e.clientHeight && e.scrollHeight > e.clientHeight + 1)
        )
      })
      return {
        width: innerWidth,
        height: innerHeight,
        contentWidth: document.documentElement.scrollWidth,
        print,
        compact,
        clipped: clipped.map((e) => e.tagName).slice(0, 8),
        metrics: styles('.metrics').gridTemplateColumns.split(' ').length,
        table: styles('td').display,
        nav: styles('nav').display,
        label:
          !compact ||
          [...document.querySelectorAll('td')].every(
            (td) => getComputedStyle(td, '::before').content === JSON.stringify(td.dataset.label)
          ),
        rowBreak: styles('#evidence tbody tr').breakInside,
        repeatedHeader: styles('thead').display === 'table-header-group'
      }
    })
    report.layouts.push({ mode, ...state })
    assert.equal(state.print, mode === 'print')
    assert.equal(state.compact, mode !== 'print' && width <= 720)
    assert.equal(state.contentWidth, width, '报告宽度超出视口')
    assert.deepEqual(state.clipped, [], '内容溢出或截断 ' + mode + ' ' + width)
    assert.equal(state.table, state.compact ? 'grid' : 'table-cell')
    assert.equal(state.metrics, state.compact ? 2 : 4)
    assert.equal(state.nav, state.print ? 'none' : 'flex')
    assert(state.label && state.rowBreak === 'avoid' && (!state.print || state.repeatedHeader))
  }
  for (const width of [1440, 901, 721, 720, 320, 390]) {
    await layout(width, width > 720 ? 960 : 844)
    if (width === 1440 || width === 390) await capture(width === 1440 ? 'desktop' : 'mobile')
  }
  result('宽屏、断点两侧与最窄 320px 下表头和字段匹配，未检测到横向溢出')
  const inView = (locator) =>
    locator.evaluate((element) => {
      const rect = element.getBoundingClientRect()
      return rect.height > 0 && rect.top >= -1 && rect.bottom <= innerHeight + 1
    })
  for (const [width, label] of [
    [390, 'mobile'],
    [1440, 'desktop']
  ]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 960 })
    await page.locator('nav a[href="#samples"]').click()
    assert(await inView(page.locator('#samples:target h2')))
    const link = page.locator('#samples .ref').first()
    const hash = await link.getAttribute('href')
    await link.click()
    const row = page.locator('#evidence tr:target')
    assert.equal('#' + (await row.getAttribute('id')), hash)
    assert(await inView(row))
    assert(await row.evaluate((e) => getComputedStyle(e).outlineStyle === 'solid'))
    await capture('evidence-' + label)
    await page.locator('footer a').click()
    assert(await inView(page.locator('#top:target h1')))
  }
  result('实点目录、样本引用、证据高亮与返回顶部，覆盖宽窄两种视口')

  // 截图为打印媒体中的 A4 可用内容宽度。另独立生成 PDF 在内存中核对实际分页与纸张。
  await page.emulateMedia({ media: 'print' })
  await layout(695, 1009, 'print')
  await page.evaluate(() => scrollTo(0, 0))
  assert(await inView(page.locator('header')))
  await capture('print')
  const pdf = await page.pdf({
    preferCSSPageSize: true,
    printBackground: true
  })
  const raw = pdf.toString('latin1')
  const pages = [...raw.matchAll(/\/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)\s*\]/g)]
  assert(raw.startsWith('%PDF-') && pages.length > 1 && pages.length === raw.match(/\/Type\s*\/Page\b/g)?.length)
  assert(pages.every(([, w, h]) => Math.abs(Number(w) - 595.28) < 2 && Math.abs(Number(h) - 841.89) < 2))
  report.pdf = { pages: pages.length, bytes: pdf.length, paper: 'A4' }
  result('打印样式隐藏导航且保留表头和行保护，浏览器已生成多页 A4 PDF')

  // 仅在内存 DOM 添加合成压力文本，原始页面、打印与证据跳转均在此之前验收。
  await page.emulateMedia({ media: 'screen' })
  const long = '#samples td[data-label="候选模块"] div'
  await page.evaluate((selector) => {
    document.querySelector(selector).textContent = 'SyntheticDriver_' + 'AB12'.repeat(42) + '.sys'
    document.querySelector('#samples .next span').textContent = '合成说明与连续字符换行验证。'.repeat(22)
  }, long)
  for (const width of [1440, 721, 390, 320]) {
    await layout(width, 900, 'stress')
    await page
      .locator(long)
      .first()
      .evaluate((e) => {
        e.scrollIntoView({ block: 'start' })
        scrollBy(0, -40)
      })
    for (const selector of [long, '#samples .next span']) {
      assert(
        await page
          .locator(selector)
          .first()
          .evaluate((e) => e.clientHeight > 2 * parseFloat(getComputedStyle(e).lineHeight))
      )
    }
    if (width === 390) await capture('stress-mobile')
  }
  result('仅在内存添加连续长模块名和多行中文，核对换行和内容边界')
}

const copy = pathFor('standalone-' + randomUUID() + '.html')
const url = pathToFileURL(copy).href
// 与 UI 验收同时运行时，浏览器始终读取本次摘要对应的独立字节快照。
writeFileSync(copy, source, { flag: 'wx' })
let browser
try {
  browser = await chromium.launch({
    executablePath: installed[1],
    headless: true,
    chromiumSandbox: true,
    args: [
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--disable-extensions',
      '--host-resolver-rules=MAP * ~NOTFOUND',
      '--no-proxy-server'
    ]
  })
  report.version = browser.version()
  const context = await browser.newContext(report.context)
  await context.route('**/*', (route) => {
    const request = route.request()
    if (request.url() === url && request.isNavigationRequest()) return route.continue()
    report.blocked++
    return route.abort()
  })
  context.on('request', (request) => {
    if (request.url() !== url) report.extraRequests++
  })
  const page = await context.newPage()
  page.setDefaultTimeout(5000)
  page.on('pageerror', () => report.browserErrors++)
  page.on('console', (message) => {
    if (message.type() === 'error') report.browserErrors++
  })
  await page.goto(url)
  assert.equal(new URL(page.url()).protocol, report.protocol)
  await inspect(page)
  report.resources = await page.evaluate(() => performance.getEntriesByType('resource').length)
  assert.equal(context.pages().length, 1)
  assert.equal(report.resources + report.blocked + report.extraRequests + report.browserErrors, 0)
  result('全新配置、禁用页面脚本、文件协议离线验收，无额外请求、弹窗与浏览器错误')
  report.passed = true
} finally {
  try {
    await browser?.close()
  } finally {
    unlinkSync(copy)
    writeFileSync(pathFor('standalone-results.json'), JSON.stringify(report, null, 2) + '\n')
  }
}
