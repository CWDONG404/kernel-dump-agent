import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import {
  bindLocalProbe, filePath, hashFile, inspect, localDirectory, localTarget, localWorker, verifyStamp,
  type PathProbe
} from '../src/main/v2/files'

// 固定盘 / 重解析属性由 Windows 原生验收覆盖。这里模拟权限变化，保持纯 TS 测试不依赖 MSBuild。
let allow = true
const checks: Parameters<PathProbe>[] = []
bindLocalProbe(async (path, kind) => { checks.push([path, kind]); return allow })

test('路径语法在任何探针与文件系统读取之前检查', async () => {
  const before = checks.length
  for (const path of ['relative.dmp', '\\\\server\\share\\mini.dmp', '//server/share/dump.dmp', '\\\\?\\D:\\dump.dmp',
    resolve('plain.dmp') + ';srv*', resolve('x') + '\\..\\mini.dmp', resolve('mini.dmp') + ' ']) {
    await assert.rejects(inspect(path), /本机/)
  }
  if (process.platform === 'win32') {
    for (const item of ['D:local.dmp', 'D:\\nul.dmp', 'D:\\aux .dmp', 'D:\\root\\LPT².log', 'D:\\root\\x:y']) {
      assert.throws(() => filePath(item), /本机/)
    }
  }
  assert.equal(checks.length, before)
})

test('初查、重新打开、指纹、目录、缓存和导出每次都先询问守卫，拒绝时不尝试打开', async t => {
  const root = resolve('.tmp')
  await mkdir(root, { recursive: true })
  const dir = await mkdtemp(join(root, 'v2-file-'))
  t.after(async () => {
    allow = true
    assert.equal(dirname(dir), root)
    await rm(dir, { recursive: true, force: true })
  })
  const file = join(dir, '合成.dmp')
  const header = Buffer.alloc(0x38)
  header.write('PAGEDU64')
  header.writeUInt32LE(0x8664, 0x30)
  await writeFile(file, header)
  const stamp = await inspect(file)
  const signal = new AbortController().signal
  await hashFile(stamp, signal)
  assert.deepEqual(checks.slice(-3), [[file, 'file'], [file, 'file'], [file, 'file']])
  allow = false
  const absent = join(dir, '未创建.dmp')
  for (const action of [() => inspect(file), () => inspect(absent), () => verifyStamp(stamp), () => hashFile(stamp, signal),
    () => localDirectory(dir), () => localTarget(join(dir, 'output.html'), 'file-or-new'),
    () => localTarget(join(dir, 'public-cache'), 'directory-or-new')]) {
    await assert.rejects(action(), /固定磁盘/)
  }
  assert.deepEqual(checks.slice(-7).map(([, kind]) => kind),
    ['file', 'file', 'file', 'file', 'directory', 'file-or-new', 'directory-or-new'])
  assert.deepEqual(await readFile(file), header)
})

test('MDMP、32 位、ARM64、未知 machine 和残缺头均在交给 DbgEng 前明确拒绝', async t => {
  const root = resolve('.tmp')
  await mkdir(root, { recursive: true })
  const dir = await mkdtemp(join(root, 'v2-header-'))
  t.after(async () => { assert.equal(dirname(dir), root); await rm(dir, { recursive: true, force: true }) })
  const path = join(dir, 'header.dmp')
  for (const [sig, machine, size, reason] of [
    ['MDMP', 0, 4, /MDMP/], ['PAGEDUMP', 0, 8, /32 位/], ['PAGEDU64', 0xaa64, 56, /ARM64/],
    ['PAGEDU64', 0, 56, /无法确认 x64/], ['PAGEDU64', 0x8664, 55, /不完整/],
    ['ABCDEFGH', 0x8664, 56, /文件头/]
  ] as const) {
    const header = Buffer.alloc(56)
    header.write(sig)
    header.writeUInt32LE(machine, 0x30)
    await writeFile(path, header.subarray(0, size))
    await assert.rejects(inspect(path), reason)
  }
})

test('基础组件缺失时路径核验失败，不能从不可用管道获得许可', async () => {
  const worker = localWorker(resolve('.tmp', 'v2-absent-component', 'absent.exe'))
  try {
    await assert.rejects(worker.check(resolve('.tmp'), 'directory'), /修复基础安装/)
    await assert.rejects(worker.check(resolve('.tmp'), 'directory'), /修复基础安装/)
  } finally { worker.close() }
})
