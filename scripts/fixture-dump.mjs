import { fixtureDump } from '../src/main/v2/lab-fixture.mjs'
export { fixtureDump }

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
