import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine, EnginePool } from '../src/main/v2/bridge'
import { inspect } from '../src/main/v2/files'

// 只用于传输错误注入。原生协议和 DbgEng 由独立集成测试覆盖。
const worker = (behavior:string) => ['-e',`
let seq=0
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const {id,op}=JSON.parse(line)
  const data = op==='open'
    ? {architecture:'x64',dumpClass:'test',code:126,args:Array(4).fill('0x0'),build:1,loaded:1,unloaded:0,processors:1,symbolPath:''}
    : {ip:'0x1234',mapping:'missing'}
  const result={op,id,ok:true,complete:false,elapsedMs:1,reason:'缺页',output:'回放 '+ (++seq),data}
  ${behavior}
})`]
const fake = (code:string,timeout?:number) => new Engine({exe:process.execPath,args:worker(code),timeout})
const signal = new AbortController().signal

test('分割的 UTF-8 帧保留部分证据标志，连续命令复用实例',async t=>{
  const engine=fake(`const b=Buffer.from(JSON.stringify(result)+'\\n')
    const split=b.indexOf(Buffer.from('回'))+1
    process.stdout.write(b.subarray(0,split))
    setTimeout(()=>process.stdout.write(b.subarray(split)),8)`)
  t.after(()=>engine.stop())
  const first=engine.run({op:'fault'},signal)
  await assert.rejects(engine.run({op:'fault'},signal),/仍有查询/)
  assert.equal((await first).output,'回放 1')
  const next=await engine.run({op:'fault'},signal)
  assert.equal(next.output,'回放 2')
  assert.equal(next.complete,false)
  assert.equal(next.reason,'缺页')
})

for(const [label,behavior] of Object.entries({
  编号错误:'result.id="xxx";console.log(JSON.stringify(result))',
  动作错序:'result.op="stack";console.log(JSON.stringify(result))',
  非法现场:'result.data.ip=42;console.log(JSON.stringify(result))',
  无效字符:'process.stdout.write(Buffer.from([255,10]))',
  多余分帧:'process.stdout.write(JSON.stringify(result)+"\\n{}\\n")',
  传输截断:'process.stdout.write(JSON.stringify(result).slice(0,-5),()=>process.exit(0))',
  越界输出:'process.stdout.write("x".repeat(8*1024*1024+1))'
})) test('拒绝异常传输并作废实例 · '+label,async t=>{
  const engine=fake(behavior,5000)
  t.after(()=>engine.stop())
  await assert.rejects(engine.run({op:'fault'},signal),/响应|无效|多余|退出|超出/)
  assert.equal(engine.alive,false)
  await assert.rejects(engine.run({op:'fault'},signal),/重开/)
})

test('超时、取消都终止底层进程，不复用未知状态',async t=>{
  const a=fake('',100)
  const b=fake('')
  t.after(()=>{a.stop();b.stop()})
  await assert.rejects(a.run({op:'open',dumpPath:'test',symbolPath:''},signal),/超时/)
  const controller = new AbortController()
  const cmd = b.run({op:'fault'},controller.signal)
  controller.abort()
  await assert.rejects(cmd,/已取消/)
  assert.equal(a.alive||b.alive,false)
})

test('参数可读性严格区分 IRP 与 PnP，不允许把字节内容或异型字段混入证据', async t=>{
  const valid={pdo:'captured',irp:'not_checked',triage:'unavailable'}
  for (const [subtype,parameterPages,accept] of [
    [3,valid,true], [4,{blockedThread:'captured',triage:'unavailable'},true],
    [4,valid,false], [3,{...valid,irp:12},false], [3,{...valid,value:'01'},false],
    [3,{blockedThread:'captured',triage:'captured'},false]
  ] as const) {
    const data={subtype,parameterPages,layers:[],devices:[]}
    const engine=fake('result.data='+JSON.stringify(data)+';console.log(JSON.stringify(result))')
    t.after(()=>engine.stop())
    const reply=engine.run({op:'power'},signal)
    if (accept) assert.deepEqual((await reply).data?.parameterPages,parameterPages)
    else await assert.rejects(reply,/响应|无效/)
    engine.stop()
  }
})

test('进程池按目标隔离，更新符号代或手动关闭时重新打开，文件变化时拒绝复用',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'kda-bridge-'))
  const path=join(dir,'fixture.dmp')
  const pool=new EnginePool({exe:process.execPath,args:worker('console.log(JSON.stringify(result))')})
  t.after(async()=>{pool.close();await rm(dir,{recursive:true,force:true})})
  const header=Buffer.alloc(72)
  header.write('PAGEDU64')
  header.writeUInt32LE(0x8664,0x30)
  await writeFile(path,header)
  const target={id:'A',file:await inspect(path),epoch:1}
  const a=await pool.open(target,[],signal)
  assert.equal(a.opened?.ok,true)
  const a2=await pool.open(target,[],signal)
  assert.equal(a2.opened,undefined)
  assert.equal(a.engine.instance,a2.engine.instance)
  const b=await pool.open({...target,id:'B'},[],signal)
  assert.notEqual(a.engine.instance,b.engine.instance)
  target.epoch++
  const a3=await pool.open(target,[],signal)
  assert.ok(a3.opened?.ok)
  assert.equal(a.engine.alive,false)
  pool.close('A')
  assert.equal(b.engine.alive,true)
  assert.equal(a3.engine.alive,false)
  assert.ok((await pool.open(target,[],signal)).opened)
  await writeFile(path,'test')
  await assert.rejects(pool.open(target,[],signal),/文件已移动/)
})
