// 仅在本仓自有合成 0x7E 上变更异常参数，不读取本机转储、内存或符号。
import { faultAccessFixture, pageFixture } from '../src/main/v2/lab-fixture.mjs'

export function inPageFixture(mode = 'timeout') {
  if (mode === 'timeout' || mode === 'device') return pageFixture(mode)
  const status = new Map([
    ['disconnected', 0xc000009dn], ['absent', 0xc000000en],
    ['resources', 0xc000009an], ['other', 0xc0000001n],
    ['noncanonical', 0x12345678c00000b5n], ['success', 0n], ['warning', 0x80000001n]
  ])
  if (!status.has(mode) && !['alias', 'image', 'short', 'extra', 'invalid', 'conflict', 'missing-context',
    'missing-record', 'wrong-ip', 'wrong-code', 'wrong-arg', 'truncated', 'write', 'execute'].includes(mode))
    throw new Error('未知的合成调入失败场景')
  const data = faultAccessFixture(mode)
  data.writeBigUInt64LE(mode === 'wrong-arg' ? 0x11223344c0000006n : mode === 'alias' ?
    0xc0000006n : 0xffffffffc0000006n, 0x40)
  for (const off of [0xf00, 0x17100]) {
    data.writeUInt32LE(0xc0000006, off)
    data.writeUInt32LE(mode === 'short' ? 2 : mode === 'extra' ? 4 : 3, off + 0x18)
    data.writeBigUInt64LE(mode === 'invalid' ? 3n : mode === 'write' ? 1n : mode === 'execute' ? 8n : 0n, off + 0x20)
    if (mode === 'execute') data.writeBigUInt64LE(data.readBigUInt64LE(0x48), off + 0x28)
    // 即使 NumberParameters=2，后续槽也刻意保留看似可用的值，不能越过参数个数采信。
    data.writeBigUInt64LE(status.get(mode) ?? 0xc00000b5n, off + 0x30)
  }
  if (mode === 'missing-context') data.writeUInt32LE(0, 0x17230)
  if (mode === 'missing-record') data.writeBigUInt64LE(0n, 0x50)
  if (mode === 'wrong-ip') data.writeBigUInt64LE(data.readBigUInt64LE(0x48) + 4n, 0x17110)
  if (mode === 'wrong-code') data.writeUInt32LE(0xc0000005, 0x17100)
  if (mode === 'truncated') {
    // 让记录末尾恰好落在已保存栈之外。第三参数不可读取，文件头的副本依旧完整。
    data.copy(data, 0x17fd0, 0x17100, 0x17130)
    data.writeBigUInt64LE(data.readBigUInt64LE(0x2048) + 0xfd0n, 0x50)
  }
  return data
}
