// 自有符号样本。只编译一份无入口、无依赖的 PE 并读取元数据，不执行或注册生成的文件。
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fixtureDump, windowsFixture } from './fixture-dump.mjs'
import { faultAccessFixture } from '../src/main/v2/lab-fixture.mjs'

export function environment() {
  const env = {}
  for (const name of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'ProgramFiles', 'ProgramFiles(x86)', 'USERPROFILE', 'LOCALAPPDATA']) {
    if (process.env[name]) env[name] = process.env[name]
  }
  return env
}

export function buildExample(root, variant = 1) {
  const cwd = join(root, 'build-' + variant)
  mkdirSync(cwd, { recursive: true })
  const options = { cwd, windowsHide: true, timeout: 30_000, encoding: 'utf8', env: environment() }
  const vswhere = join(options.env['ProgramFiles(x86)'], 'Microsoft Visual Studio', 'Installer', 'vswhere.exe')
  const cl = execFileSync(vswhere, ['-latest', '-products', '*', '-requires',
    'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-utf8', '-find', 'VC\\Tools\\MSVC\\*\\bin\\Hostx64\\x64\\cl.exe'],
    options).trim().split(/\r?\n/)[0]
  if (!cl) throw Error('该测试需要用于本项目构建的 MSVC x64 工具链')
  const source = [
    'struct KdaTestInfo { int Header; unsigned long long Payload; };',
    'extern "C" __declspec(dllexport) int KdaTestExport(KdaTestInfo* info) {',
    '  return info->Header + ' + variant + ';',
    '}'
  ].join('\n')
  writeFileSync(join(cwd, 'example.cpp'), source)
  execFileSync(cl, ['/nologo', '/c', '/Z7', '/Od', '/GS-', '/Foexample.obj', 'example.cpp'], options)
  execFileSync(join(dirname(cl), 'link.exe'), ['/nologo', '/dll', '/noentry', '/debug:full', '/nodefaultlib',
    '/incremental:no', '/machine:x64', '/out:ExampleIO.sys', '/pdb:ExampleIO.pdb', '/pdbaltpath:%_PDB%', 'example.obj'], options)
  const pe = readFileSync(join(cwd, 'ExampleIO.sys'))
  const pdb = readFileSync(join(cwd, 'ExampleIO.pdb'))
  const nt = pe.readUInt32LE(0x3c)
  const timestamp = pe.readUInt32LE(nt + 8)
  const size = pe.readUInt32LE(nt + 24 + 56)
  const dump = fixtureDump()
  dump.writeUInt32LE(timestamp, 0x19000 + 0x90 + 0x88)
  dump.writeUInt32LE(size, 0x19000 + 0x90 + 0x48)
  // 此样本只有一段代码，入口位于第一个代码节内。
  const sections = nt + 24 + pe.readUInt16LE(nt + 20)
  const ip = 0xfffff80220400000n + BigInt(pe.readUInt32LE(sections + 12))
  for (const offset of [0x48, 0x348 + 0xf8, 0xf10, 0x17110, 0x17200 + 0xf8]) dump.writeBigUInt64LE(ip, offset)
  return { dir: cwd, dump, pe, pdb, timestamp, size }
}

// 将私有测试 PE 的头与节按虚拟布局放进合成转储。只借用小转储的页区，未创建可执行映射。
export function dumpWithImage(sample) {
  const { pe, size } = sample
  if (size > 0x10000) throw Error('测试 PE 长度超出合成页区')
  const data = Buffer.from(sample.dump)
  const memory = 0x17000
  const base = 0xfffff80220400000n
  data.copy(data, 0x30000, 0x19000, 0x1a400)
  data.writeUInt32LE(0x30000, 0x2030)
  data.writeUInt32LE(0x31000, 0x2038)
  data.writeUInt32LE(0x31000, 0x30000)
  data.writeUInt32LE(0x31100, 0x30090)
  data.writeBigUInt64LE(base, 0x2048)
  data.writeBigUInt64LE(base, 0x348 + 0x98)
  data.writeUInt32LE(size, 0x202c)
  data.fill(0, memory, memory + size)
  const nt = pe.readUInt32LE(0x3c)
  const count = pe.readUInt16LE(nt + 6)
  const sections = nt + 24 + pe.readUInt16LE(nt + 20)
  pe.copy(data, memory, 0, pe.readUInt32LE(nt + 24 + 60))
  for (let i = 0; i < count; ++i) {
    const header = sections + 40 * i
    const va = pe.readUInt32LE(header + 12)
    const length = pe.readUInt32LE(header + 16)
    const offset = pe.readUInt32LE(header + 20)
    pe.copy(data, memory + va, offset, offset + length)
  }
  return data
}

export { faultAccessFixture }

// 当前 CPU 仍指向 ExampleIO.sys，异常记录与保存的 RIP 单独指向零。
// 与 faultAccessFixture('null') 的“有效 RIP 写入零”是两个不同现场。
export function executeZeroFixture(mode = 'zero') {
  const data = faultAccessFixture('null')
  if (mode === 'alias') data.writeUInt32LE(0x1000007e, 0x38)
  data.writeBigUInt64LE(0n, 0x48)
  for (const off of [0xf00, 0x17100]) {
    data.writeBigUInt64LE(mode === 'address' ? 0x20n : 0n, off + 0x10)
    data.writeBigUInt64LE(mode === 'write' ? 1n : 8n, off + 0x20)
    data.writeBigUInt64LE(mode === 'target' ? 0x10n : 0n, off + 0x28)
    if (mode === 'short') data.writeUInt32LE(1, off + 0x18)
  }
  if (mode !== 'rip') data.writeBigUInt64LE(0n, 0x172f8)
  if (mode === 'flags') data.writeUInt32LE(0, 0x17230)
  if (mode === 'rsp') data.writeBigUInt64LE(0n, 0x17298)
  if (mode === 'record') data.writeBigUInt64LE(0n, 0x50)
  if (mode === 'status') data.writeBigUInt64LE(0xffffffffc0000096n, 0x40)
  return data
}

// 仅用于 10.0.22621.382 的离线公共符号回归。所有地址、线程和链表均为此处构造。
// 布局用该构建公开的内核 PDB 和 lookup.field 核对，产品代码不使用这些固定偏移。
export function powerFixture(mode = 'power', legacyName = false) {
  const data = windowsFixture(mode)
  // 旧版在线测试把该构建的 PE 放在 ntkrnlmp.exe 目录。与本地文件同名，避免向缓存写入别名。
  if (legacyName) data.write('ntkrnlmp.exe', 0x1a004, 'utf16le')
  const base = 0xffff840000002000n
  const memory = 0x17000
  const pointer = n => base + BigInt(n)
  const q = (off, target) => data.writeBigUInt64LE(pointer(target), memory + off)
  const pair = (off, target) => { q(off, target); q(off + 8, target) }
  const links = (a, b) => { pair(a, b); pair(b, a) }
  data.writeUInt32LE(0x2000, 0x2000 + 44)
  const active = 0x60, process = 0x1000, thread = 0x800
  data.writeBigUInt64LE(pointer(active), 0x28)
  links(active, process + 0x448)
  links(process + 0x5e0, thread + 0x538)
  data[memory + process] = 3
  data.writeBigUInt64LE(4n, memory + process + 0x440)
  data[memory + thread] = 6
  data[memory + thread + 0x184] = 5
  data[memory + thread + 0x283] = 7
  data.writeBigUInt64LE(4n, memory + thread + 0x4c8)
  data.writeBigUInt64LE(123n, memory + thread + 0x4d0)
  const triage = 0x700
  const pnp = mode === 'pnp'
  data.writeUInt16LE(pnp ? 0x8001 : 0x8000, memory + triage)
  data.writeUInt16LE(1, memory + triage + 2)
  q(triage + 8, 0x740)
  q(triage + 16, 0x750)
  if (pnp) {
    data.writeBigUInt64LE(4n, 0x40)
    data.writeBigUInt64LE(600n, 0x48)
    data.writeBigUInt64LE(pointer(thread), 0x50)
    data.writeBigUInt64LE(pointer(triage), 0x58)
    const second = 0x1700
    data.copy(data, memory + second, memory + thread, memory + thread + 0x700)
    data.writeBigUInt64LE(789n, memory + second + 0x4d0)
    q(process + 0x5e8, second + 0x538)
    q(thread + 0x538, second + 0x538)
    q(second + 0x538, process + 0x5e0)
    q(second + 0x540, thread + 0x538)
    q(thread + 0x220, process)
    q(second + 0x220, process)
    // 只提供第二个线程的栈边界，不提供有效的换出上下文。不可借用当前线程的栈。
    q(second + 0x58, 0x300)
    q(second + 0x30, 0x180)
    q(second + 0x38, 0x600)
    q(second + 0x28, 0x600)
  } else {
    data.writeBigUInt64LE(pointer(triage), 0x50)
    q(triage + 24, 0x760)
    q(0x200 + 0x98, thread)
    const slot = 0x172d0
    data[slot + 3] = 0xe0
    data.writeUInt32LE(mode === 'wrong-operation' ? 4 : 1, slot + 0x10)
    data.writeUInt32LE(mode === 'resume' ? 1 : 4, slot + 0x18)
    data.writeBigUInt64LE(mode === 'unknown-completion' ? pointer(0x930) : 0xfffff80110012000n, slot + 0x38)
    // 一条独立 PDO → 附加设备链，与 IRP 的活动位置进行交叉核对。
    data.writeUInt16LE(3, memory + 0x100)
    q(0x108, 0x500)
    q(0x118, 0x400)
    data.writeUInt16LE(4, memory + 0x500)
    data.writeBigUInt64LE(0xfffff80110000000n, memory + 0x518)
  }
  return data
}
