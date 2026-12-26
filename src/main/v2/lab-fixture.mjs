// 完全合成的 x64 小型内核转储。仅含故障元数据、虚构模块和最少量的记录，不读取宿主内存。
// 布局与字段名称参照 https://github.com/rizinorg/rizin/blob/dev/librz/bin/format/dmp/dmp_specs.h
export function fixtureDump({ code = 0x7e, conflict = false, noOwner = false, withPage = false, withoutContext = false } = {}) {
  const size = 0x40000, data = Buffer.alloc(size)
  const d = (offset, value) => data.writeUInt32LE(value, offset)
  const q = (offset, value) => data.writeBigUInt64LE(BigInt(value), offset)
  const kernel = 0xfffff80110000000n
  const driver = 0xfffff80220400000n
  const ip = driver + 0x3420n
  // 有指令的合成场景按页内地址别名复用下方已保存的数据，和真实用户转储无关。
  const stack = withPage ? ip-0x420n : 0xffff840000002000n
  const rec = stack + 0x100n, context = stack + 0x200n
  data.write('PAGEDU64')
  d(8,15); d(12,22621)
  q(16,0x1000); q(24,kernel+0x5000n); q(32,kernel+0x6100n); q(40,kernel+0x6200n)
  d(0x30,0x8664); d(0x34,1); d(0x38,code)
  const status = withPage ? 0x80000003 : 0xc0000096
  const args = code === 0x133 ? [1,0x1e00,kernel+0x25000n,0] : code === 0x9f ? [3,rec,0,context] :
    [0xffffffff00000000n + BigInt(status),ip,code === 0x3b ? context : rec,code === 0x3b ? 0 : context]
  args.forEach((value,i)=>q(0x40+i*8,value))
  q(0x80,kernel+0x5000n)
  const registers=(off,rip)=>{
    d(off+0x30,0x10001f)
    data.writeUInt16LE(withPage ? 0 : 0x10,off+0x38);data.writeUInt16LE(0x18,off+0x42)
    d(off+0x44,0x202); q(off+0x98,stack); q(off+0xf8,rip)
  }
  registers(0x348,ip)
  d(0xf00,status); q(0xf10,ip)
  d(0xf98,4); q(0xfa0,size);q(0xfa8,133485408000000000n)
  q(0x1030,1200000000); d(0x1040,1)
  const t=0x2000
  d(t+4,size); d(t+8,size-4); d(t+12,0x348);d(t+16,0xf00)
  d(t+28,0x3000); d(t+32,0x13000); d(t+36,0x15000)
  d(t+40,0x17000);d(t+44,0x1000);d(t+48,0x19000);d(t+52,noOwner?1:2)
  d(t+56,0x1a000);d(t+60,0x400)
  q(t+72,stack)
  const module=(index,base,name,length)=>{
    const at=0x19000+index*0x90, pool=0x1a000+index*0x100
    d(at,pool); q(at+0x38,base); q(at+0x40,base+0x1000n);d(at+0x48,length)
    d(at+0x88,0x62400001)
    d(pool,name.length);data.write(name,pool+4,'utf16le')
  }
  module(0,kernel,'ntoskrnl.exe',0x2000000)
  if (!noOwner) module(1,driver,'ExampleIO.sys',0x20000)
  if (!withoutContext && !withPage) {
    d(0x17100,status);q(0x17110,ip)
    registers(0x17200,conflict?ip+0x10n:ip)
  }
  if (withPage) {
    // 在保存的页尾写入仅供反汇编的断点。这个场景不保存独立上下文。
    data[0x17420]=0xcc
  }
  data.write('TRGD',size-4)
  return data
}

// 合成 0x7E 访问违规。目标可以位于保存的栈、缺页的内核映像或零地址附近。
export function faultAccessFixture(mode = 'captured') {
  const data = fixtureDump({ code: mode === 'alias' ? 0x1000007e : 0x7e, conflict: mode === 'conflict' })
  data.writeBigUInt64LE(0xffffffffc0000005n, 0x40)
  const target = mode === 'image' ? 0xfffff80110012000n : mode === 'null' ? 0n :
    mode === 'low' ? 0x18n : 0xffff840000002200n
  for (const offset of [0xf00, 0x17100]) {
    data.writeUInt32LE(0xc0000005, offset)
    data.writeUInt32LE(mode === 'short' ? 1 : 2, offset + 0x18)
    data.writeBigUInt64LE(mode === 'invalid' ? 3n : 1n, offset + 0x20)
    data.writeBigUInt64LE(target, offset + 0x28)
  }
  return data
}

// 与故障指令、目标和上下文均相同的另一文件对照，只有第三槽不同。未使用实际转储。
export function pageFixture(role) {
  if (role !== 'timeout' && role !== 'device') throw new Error('未知的合成调入角色')
  const data = faultAccessFixture('captured')
  data.writeBigUInt64LE(0xffffffffc0000006n, 0x40)
  for (const offset of [0xf00, 0x17100]) {
    data.writeUInt32LE(0xc0000006, offset)
    data.writeUInt32LE(3, offset + 0x18)
    data.writeBigUInt64LE(0n, offset + 0x20)
    data.writeBigUInt64LE(role === 'timeout' ? 0xc00000b5n : 0xffffffffc0000185n, offset + 0x30)
  }
  return data
}

// 三个选择题共用相同的两个对照，唯一区别是 A 的异常参数。B 中的内核特意重定位，
// 使 A 的访问地址与 B 的指令地址数值不同。C 与 A 保留相同故障指令但时间不同。
export function peerFixture(role) {
  if (role === 'image' || role === 'null' || role === 'captured') return faultAccessFixture(role)
  const data = faultAccessFixture('null')
  function shift(offset, delta) {
    data.writeBigUInt64LE(data.readBigUInt64LE(offset) + delta, offset)
  }
  if (role === 'same-site') {
    shift(0xfa8, 10_000_000n)
  } else if (role === 'relocated') {
    shift(0xfa8, 20_000_000n)
    for (const offset of [0x18, 0x20, 0x28, 0x80, 0x19038, 0x19040]) shift(offset, 0x300000000n)
    for (const offset of [0x48, 0xf10, 0x17110, 0x348 + 0xf8, 0x17200 + 0xf8])
      data.writeBigUInt64LE(0xfffff80410012000n, offset)
    for (const offset of [0xf28, 0x17128]) data.writeBigUInt64LE(0xfffff80220403420n, offset)
  } else throw new Error('未知的合成对照角色')
  return data
}
