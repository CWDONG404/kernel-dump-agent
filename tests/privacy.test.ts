import assert from 'node:assert/strict'
import test from 'node:test'
import { ReviewConsent } from '../src/main/consent'
import { createExample } from '../src/main/example'
import { renderReportHtml } from '../src/main/html-report'
import { buildKimiRequest } from '../src/main/kimi-client'
import { redactEvidence, redactText } from '../src/main/redaction'
import { buildLocalReport, parseBugcheck, redactReportForExport } from '../src/main/report'
import { evidence, fixedDump, fixedSettings } from './fixtures'

const ctx = { sessionId: 'example', settings: fixedSettings, key: 'test-only' }
const shadow = evidence({ id: 'ev-other', content: 'OMITTED', redactedContent: 'OMITTED' })

test('按顺序校验停止码与四个参数，忽略无关函数名', () => {
  const result = parseBugcheck([evidence({ content: 'HelperFunction(dead)' }), evidence({
    category: 'bugcheck',
    content: 'Bugcheck code 0000009F\nArguments 00000000`00000003 ffff9999`12345678 0 0'
  })])
  assert.equal(result.code, '0x9f')
  assert.equal(result.name, 'DRIVER_POWER_STATE_FAILURE')
  assert.equal(result.parameters.length, 4)
  assert.equal(parseBugcheck([evidence({ content: 'SomeFunction(123)' })]).code, 'unknown')
})

test('地址上下文可复用，路径、IPv6、URL 与凭据不保留', () => {
  const raw = [
    'D:\\Work Files\\Fixture Person\\Q4-case.dmp ffff8888`00001234',
    'owner 0xffff888800001234',
    '\\\\device\\case\\restricted\\file.bin',
    'UserName: system-example',
    '2001:db8::26 fe80::abc:1%2',
    'https://example.invalid/private?q=confidential',
    'Authorization: Bearer test-only',
    'password=local-fixture'
  ].join('\n')
  const result = redactText(raw)
  assert.doesNotMatch(result, /Fixture Person|Q4-case|ffff8888|restricted|system-example|2001:db8|fe80|example\.invalid|test-only|local-fixture/)
  assert.equal(result.match(/ADDR_001/g)?.length, 2)
})

test('旧会话导出时重新脱敏文件名、元数据、地址、命令与引擎输出', () => {
  const item = evidence({
    title: 'Computer Name: DEVICE-FIXTURE',
    command: '.extpath "C:\\Users\\Fixture\\extensions"',
    content: 'BugCheck 9F, {3, ffff8800abcdef01, 0, 0}\nD:\\Lab\\private-case.dmp',
    redactedContent: 'stale-secret'
  })
  const report = buildLocalReport('original-session', {
    ...fixedDump, fileName: 'private-case.dmp', fingerprint: 'private-fingerprint',
    path: 'D:\\Lab\\private-case.dmp'
  }, [item])
  report.apiUsage = { model: 'test', providerId: 'kimi-code', requestId: 'private-request' }
  report.remediation = ['检查 private-case.dmp 的调用栈', '联系 test@example.invalid']
  report.contributingFactors = ['Host Name: host-fixture']
  report.uncertainties = ['检查 192.0.2.43']
  report.summary = '<script>alert(1)</script>'
  const rendered = renderReportHtml(report)
  for (const text of [JSON.stringify(redactReportForExport(report)), rendered]) {
    assert.doesNotMatch(text, /DEVICE-FIXTURE|Users|private-case|private-fingerprint|original-session|private-request|ffff8800abcdef01|stale-secret|test@example|host-fixture|192\.0\.2\.43/i)
    assert.match(text, /ADDR_001/)
  }
  assert.doesNotMatch(rendered, /<script>/)
  assert.match(rendered, /&lt;script&gt;/)
  assert.match(rendered, /href="#ev-0"/)
  assert.equal(report.dump.fingerprint, 'private-fingerprint')
})

test('预览不包含原始字段，不分享转储元数据或私有扩展路径', () => {
  const gate = new ReviewConsent()
  const items = [
    evidence({ category: 'dump', id: 'ev-dump', content: 'raw-fingerprint' }),
    evidence({ id: 'ev-path', command: '.extpath "C:\\Users\\Fixture\\build"', content: 'host-info' }),
    evidence({ title: 'Host Name: internal-demo', content: 'File: D:\\private\\real-case.dmp', redactedContent: 'legacy-text' }),
    shadow
  ]
  const shown = gate.preview(ctx, 'k3', items, ['ev-001'])
  assert.deepEqual(shown.evidence.map(item => item.id), ['ev-001', 'ev-other'])
  assert.equal('content' in shown.evidence[0]!, false)
  assert.doesNotMatch(JSON.stringify(shown), /raw-fingerprint|host-info|internal-demo|Fixture|legacy-text|real-case/)
  assert.doesNotMatch(JSON.stringify(shown.request), /OMITTED/)
  const sent = gate.consume(ctx, shown.previewId)
  assert.equal(sent.body, JSON.stringify(shown.request))
  assert.deepEqual(sent.selectedIds, ['ev-001'])
  assert.throws(() => gate.consume(ctx, shown.previewId))
})

test('空选、伪造编号、过期、重复和切换配置均无法发送', () => {
  const gate = new ReviewConsent()
  const create = () => gate.preview(ctx, 'k3', [evidence()])
  assert.throws(() => gate.preview(ctx, 'k3', [evidence()], []))
  assert.throws(() => gate.preview(ctx, 'k3', [evidence()], ['ev-fake']))
  const prev = create()
  const next = create()
  assert.throws(() => gate.consume(ctx, prev.previewId))
  assert.throws(() => gate.consume({ ...ctx, key: 'changed' }, next.previewId))
  const changed = create()
  assert.throws(() => gate.consume({ ...ctx, settings: { ...fixedSettings, selectedProviderId: 'kimi-code' } }, changed.previewId))
  const noKey = gate.preview({ ...ctx, key: null }, 'k3', [evidence()])
  assert.equal(noKey.canSend, false)
  assert.throws(() => gate.consume(ctx, noKey.previewId))
  const expiring = create()
  const clock = Date.now
  try {
    Date.now = () => expiring.expiresAt
    assert.throws(() => gate.consume(ctx, expiring.previewId), /过期/)
  } finally { Date.now = clock }
})

test('样例通过实际解析器和导出路径，默认选择不泄露机器和文件信息', () => {
  const session = createExample()
  assert.equal(session.report?.bugcheck.code, '0x9f')
  assert.equal(session.report?.bugcheck.parameters.length, 4)
  assert.equal(session.report?.rootCause.title, 'samplebus.sys')
  assert.equal(session.report?.symbolHealth.status, 'partial')
  assert.equal(session.dump.path, '')
  const body = buildKimiRequest('kimi-code', 'k3', fixedSettings, redactEvidence(session.evidence))
  assert.doesNotMatch(JSON.stringify(body), /ffffa104|resume-0x9f|reasoning_content/)
  const html = renderReportHtml(session.report!)
  assert.match(html, /samplebus\.sys/)
  assert.doesNotMatch(html, /ffffa104|resume-0x9f/)
})

test('撤销当前授权立即失效，迟到的旧窗口关闭事件不能撤销新预览', () => {
  const gate = new ReviewConsent()
  const first = gate.preview(ctx, 'model', [evidence()])
  const second = gate.preview(ctx, 'model', [evidence()])
  gate.clear(first.previewId)
  assert.ok(gate.consume(ctx, second.previewId))
  const last = gate.preview(ctx, 'model', [evidence()])
  gate.clear(last.previewId)
  assert.throws(() => gate.consume(ctx, last.previewId))
})

test('异常码与地址分开处理。只允许 0x3B 和 0x7E 的参数一还原 32 位异常码', () => {
  for (const [content, code] of [
    ['Bugcheck code 0000003B\nArguments 00000000`c0000005 ffff800012345678 ffffffff`c0000005 0', '0x3b'],
    ['BugCheck 7E, {ffffffffc0000005, ffff800012345678, 0, 0}', '0x7e']
  ]) {
    const item = evidence({ content: content!, category: 'bugcheck', command: 'ReadBugCheckData' })
    const safe = redactReportForExport(buildLocalReport('unit', fixedDump, [item]))
    assert.equal(safe.bugcheck.code, code)
    assert.equal(safe.bugcheck.parameters[0], '0xC0000005')
    assert.equal(safe.bugcheck.parameters[1], '[ADDR_001]')
    assert.match(safe.evidence[0]!.redactedContent, /0xC0000005/)
    assert.doesNotMatch(JSON.stringify(safe), /ffff8000|ffffffff|00000000`/i)
    const view = new ReviewConsent().preview(ctx, 'model', [item], undefined, 'loop')
    assert.match(JSON.stringify(view.request), /0xC0000005/)
    assert.doesNotMatch(JSON.stringify(view.request), /ffff8000|ffffffff|00000000`/i)
  }
  const item = evidence({ category: 'bugcheck', content: 'Bugcheck code 000000D1\nArguments ffffffffc0000005 2 0 ffff800012345678' })
  assert.doesNotMatch(redactEvidence([item])[0]!.redactedContent, /C0000005/i)
})
