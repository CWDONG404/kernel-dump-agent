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

// 用 Winbindex 的公开元数据标识 10.0.22621.382。下面的结构布局仅供构造该版本的合成输入。
// 产品代码在运行时查询目标符号中的类型，绝不能套用测试样例的偏移。
export function windowsFixture(mode='symbols') {
  const power=mode!=='symbols'
  const dump=fixtureDump(power ? {code:0x9f,withoutContext:true} : {noOwner:true})
  dump.writeUInt32LE(3372716246,0x19000+0x88)
  dump.writeUInt32LE(17068032,0x19000+0x48)
  if (!power) return dump
  const stack=0xffff840000002000n
  const row=0x17200
  dump.writeUInt16LE(6,row)
  dump.writeUInt16LE(0xd0+0x48,row+2)
  dump[row+0x42]=1;dump[row+0x43]=mode==='invalid-slot'?2:1
  dump.writeBigUInt64LE(stack+0x2d0n,row+0xb8)
  dump[row+0xd0]=mode==='other-request'?3:0x16;dump[row+0xd1]=2
  dump.writeBigUInt64LE(stack+0x400n,row+0xd0+0x28)
  dump.writeUInt16LE(3,0x17400)
  dump.writeBigUInt64LE(stack+0x600n,0x17408)
  dump.writeUInt16LE(4,0x17600)
  dump.writeBigUInt64LE(mode==='wrong-image'?0xfffff80220400100n:0xfffff80220400000n,0x17618)
  return dump
}

// 旧版 HTML 的虚构长列表。用它检查依据跳转，避免测试依赖任何真实报告。
export function legacyFixture() {
  const modules=Array.from({length:230},(_,i)=>
    '[ADDR_'+(100+i*2)+'] [ADDR_'+(101+i*2)+'] Fixture'+i+' Fixture'+i+'.sys')
  modules.push('[ADDR_880] [ADDR_881] MockFilter MockFilter.sys 17BDAB26 (This is a reproducible build file hash, not a timestamp)')
  const frames=Array.from({length:105},(_,i)=>
    '[ADDR_'+(600+i*2)+'] [ADDR_'+(601+i*2)+'] : 0 0 : nt!Example'+i)
  frames.push('[ADDR_905] [ADDR_014] : 0 0 : nt!Dispatch+0x32 (TrapFrame @ [ADDR_907])',
    'Unable to load image MockFilter.sys, Win32 error 0n2',
    '[ADDR_909] [ADDR_910] : 0 0 : MockFilter+0xaf51',
    '[ADDR_911] [ADDR_912] : 0 0 : MockFilter+0x5355',
    '[ADDR_913] [ADDR_914] : 0 0 : MockFilter+0x103')
  const items=[
    ['.reload','符号状态','Kernel symbols unavailable'],
    ['ReadBugCheckData','停止码与参数','Bugcheck code 7E\nArguments 0xC0000096 [ADDR_014] [ADDR_015] [ADDR_016]'],
    ['lm t n','已加载的模块',modules.join('\n')],['kv','调用栈',frames.join('\n')],
    ['!analyze -v','自动分析摘要','No export analyze found']
  ]
  return '<!doctype html><html><body><header><b>Kernel Dump Agent Pro / 内核转储复核 · 合成示例</b></header>'+
    '<h1>旧报告中的文字不参与诊断</h1>'+items.map(([cmd,title,output],i)=>
      '<article id="ev-'+i+'"><small>0'+(i+1)+' &nbsp; '+cmd+'</small><h3>'+title+'</h3><pre>'+output+'</pre></article>'
    ).join('')+'<footer>Kernel Dump Agent Pro 0.3.0</footer></body></html>'
}
