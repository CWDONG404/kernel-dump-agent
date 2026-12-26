import assert from 'node:assert/strict'
import { test } from 'node:test'
import { diagnostic, liveOnly } from '../src/shared/v2/live'

test('逐类核对已查证的 48 个专用实时转储码，不能把间隔内其他编号一并纳入', () => {
  const known = new Set([
    // 显示、黑屏与窗口系统
    0x117, 0x141, 0x142, 0x187, 0x190, 0x193, 0x1a1, 0x1a8, 0x1b0, 0x1b8, 0x21c8,
    // 网络、共享与群集
    0x156, 0x15e, 0x165, 0x166, 0x167, 0x168, 0x169, 0x16a, 0x16b, 0x16f, 0x179,
    0x188, 0x195, 0x19d, 0x1a7,
    // 电源、总线与设备状态
    0x15c, 0x15d, 0x15f, 0x17c, 0x17d, 0x198, 0x1a4, 0x1a5, 0x1a6, 0x1a9, 0x1d4, 0x1e1,
    // 其他诊断、看门狗与人工采集
    0xab, 0x161, 0x175, 0x1a3, 0x1c4, 0x1c5, 0x1c9, 0x1cc, 0x1d1, 0x1f5
  ])
  assert.equal(known.size, 48)
  for (let code = 0; code <= 0xffff; code++)
    assert.equal(liveOnly(code), known.has(code), '0x' + code.toString(16))
})

test('双用途代码、相邻的真实停止码及别名不可直接视为实时快照', () => {
  for (const code of [0x124, 0x144, 0x164, 0x116, 0xc4, 0x9f, 0x7e, 0x1000007e, 0x1e, 0x3b, 0x133])
    assert.equal(liveOnly(code), false)
  assert.equal(liveOnly(0x117), true)
  assert.equal(liveOnly(0x1c4), true)
})

test('双用途码显示官方名称并明确两种采集方式均有可能', () => {
  assert.equal(diagnostic(0x124)?.name, 'WHEA_UNCORRECTABLE_ERROR')
  assert.equal(diagnostic(0x144)?.name, 'BUGCODE_USB3_DRIVER')
  assert.equal(diagnostic(0x164)?.name, 'WIN32K_CRITICAL_FAILURE')
  for (const code of [0x124, 0x144, 0x164]) assert.equal(diagnostic(code)?.kind, 'either')
})

test('只接受原始数值精确匹配，不截断高位或推测编号', () => {
  for (const code of [0x100000141, 0x10000141, 0x141 - 2 ** 32, 0x141 + 0.5, NaN, Infinity, -1, 0])
    assert.equal(liveOnly(code), false)
})
