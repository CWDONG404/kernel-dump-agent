import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { createExample } from '../src/main/example'
import { renderReportHtml } from '../src/main/html-report'

test('仓库示例与当前版本的真实导出一致，所有报告锚点都可定位', () => {
  const html = readFileSync('docs/example-report.html', 'utf8').replaceAll('\r\n', '\n')
  const expected = renderReportHtml(createExample().report!)
  assert.ok(html.trim() === expected.trim(), '请重新导出合成示例，核对后更新 docs/example-report.html')
  assert.equal(html.match(/<article id="ev-/g)?.length, 7)
  assert.doesNotMatch(html, /<script\b|https?:\/\/|ffffa104|[a-z]:\\Users\\/i)
  for (const match of html.matchAll(/href="#([^"]+)"/g)) {
    assert.ok(html.includes('id="' + match[1] + '"'))
  }
})

test('项目说明中的本地文档、图像和代码链接均有对应文件', () => {
  const files = ['README.md', 'docs/privacy.md', 'docs/verification.md', 'native/README.md', 'THIRD-PARTY-NOTICES.md']
  for (const file of files) {
    const markdown = readFileSync(file, 'utf8')
    for (const match of markdown.matchAll(/\]\(([^)]+)\)/g)) {
      const link = match[1]!
      if (link.startsWith('https://') || link.startsWith('#')) continue
      const target = resolve(dirname(file), link.split('#')[0]!)
      assert.ok(statSync(target).isFile(), file + ' 缺少文件 ' + link)
    }
  }
})
