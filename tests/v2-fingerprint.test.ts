import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { EnginePool, Query } from '../src/main/v2/bridge'
import { Collector } from '../src/main/v2/collector'
import { inspect } from '../src/main/v2/files'
import { addSample, Journal, newCase, summary } from '../src/main/v2/journal'
import { ModelGateway } from '../src/main/v2/models'
import { Vault } from '../src/main/v2/vault'
import { Workspace, type Host } from '../src/main/v2/workspace'
import { current, type Activity, type CaseFile, type IndexRow } from '../src/shared/v2/case'

// 使用真实分块文件和案件库。调试器只返回最小合成数据，禁止查找或读取用户转储。
async function setup(t:TestContext,bytes=5*1024*1024,cancelAt:'A'|'B'='A') {
  const root=resolve('.tmp')
  await mkdir(root,{recursive:true})
  const dir=await mkdtemp(join(root,'fingerprint-test-'))
  const data=Buffer.alloc(bytes)
  data.write('PAGEDU64')
  data.writeUInt32LE(0x8664,0x30)
  const file=newCase('仅合成指纹调查')
  for(const key of ['a','b']) {
    const path=join(dir,key+'.dmp')
    await writeFile(path,data,{flag:'wx'})
    addSample(file,await inspect(path))
  }
  const vault=new Vault<CaseFile,IndexRow>(':memory:')
  vault.create(file,summary(file))
  const journal=new Journal(file,vault)
  const signal=new AbortController()
  const opened=new Set<string>()
  const result=(op:string,body:unknown)=>({op,id:'fake',ok:true,complete:true,output:'',elapsedMs:1,data:body})
  const pool={
    async open(s:{id:string}) {
      const fresh=!opened.has(s.id)
      opened.add(s.id)
      return {engine:{instance:s.id,async run(q:Query) {
        if(q.op==='modules')return result('modules',{loaded:0,unloaded:0,total:0,offset:0,nextOffset:null,modules:[],missing:[]})
        if(q.op==='stack')return {...result('stack',{threadId:'current',contextRestored:true,truncated:false,
          frames:cancelAt==='A'?[{index:0,ip:'0x100',stack:'0x200',returnAddress:'0x0',mapping:'missing'}]:[]}),
          complete:cancelAt==='A'}
        throw new Error('不应执行其他调试操作')
      }},opened:fresh?result('open',{architecture:'x64',dumpClass:'Kernel',code:0x133,args:['0x0','0x0','0x0','0x0'],
        build:22621,loaded:0,unloaded:0,processors:1,symbolPath:''}):undefined}
    },
    close(id:string){opened.delete(id)}
  } as unknown as EnginePool
  const collector=new Collector(journal,{pool,progress:item=>{
    if(item.label==='核对文件指纹'&&item.target===cancelAt&&item.done)signal.abort()
  }})
  const events:Activity[]=[]
  const host:Host={choose:async()=>{throw new Error('禁止自动选择或重新关联')},locate:()=>{},license:async()=>{},
    output:async()=>false,enhance:async()=>undefined}
  const cancelNext={enabled:false}
  const workspace:Workspace=new Workspace(dir,vault,new ModelGateway({directory:dir}),host,state=>{
    if(state.task)events.push(state.task)
    if(cancelNext.enabled&&state.task?.label==='核对文件指纹'&&state.task.done===0){
      cancelNext.enabled=false
      void workspace.request({op:'cancel'})
    }
  })
  t.after(async()=>{
    workspace.close()
    assert.equal(dirname(dir),root)
    await rm(dir,{recursive:true,force:true})
  })
  await assert.rejects(collector.initial(file.samples,signal.signal),{name:'AbortError'})
  assert.equal((await workspace.request({op:'open',id:file.id})).ok,true)
  return {file:workspace.snapshot().file!,workspace,events,dir,data,cancelNext}
}

test('指纹阶段取消保留已完成初查与尚未开始哈希的样本，补算不启动引擎或重复调查',async t=>{
  const {workspace,file,data}=await setup(t)
  assert.deepEqual(file.samples.map(s=>s.status),['ready','ready'])
  assert.deepEqual(file.samples.map(s=>s.file.sha256),['',''])
  assert.deepEqual(file.evidence.filter(e=>e.op==='hash').map(e=>[e.target,e.coverage]),[['A','cancelled']])
  const original=file.samples.map(s=>[s.open?.ref,s.stacks[0]?.ref,s.epoch])
  const evidence=file.evidence.length
  assert.notEqual(current(file)!.pairs[0]!.kind,'duplicate')
  for(const s of file.samples) {
    const result=await workspace.request({op:'fingerprint',sample:s.id})
    assert.equal(result.ok,true,result.detail)
    assert.equal(result.ref,s.actions.hash)
    assert.equal(s.file.sha256,createHash('sha256').update(data).digest('hex'))
    assert.equal(JSON.parse(workspace.raw(file.id,result.ref!)).sha256,s.file.sha256)
    assert.deepEqual(await readFile(s.file.path),data)
  }
  assert.deepEqual(file.samples.map(s=>[s.open?.ref,s.stacks[0]?.ref,s.epoch]),original)
  assert.deepEqual(file.evidence.slice(evidence).map(e=>e.op),['hash','hash'])
  assert.equal(current(file)!.pairs[0]!.kind,'duplicate')
  assert.equal((await workspace.request({op:'fingerprint',sample:'A'})).ok,false)
  assert.equal((await workspace.request({op:'fingerprint',sample:'A',path:'forged'})).ok,false)
  assert.equal((await workspace.request({op:'home'})).ok,true)
  assert.equal((await workspace.request({op:'open',id:file.id})).ok,true)
  assert.equal(current(workspace.snapshot().file!)!.pairs[0]!.kind,'duplicate')
})

test('无指纹时原件缺失或同名替换，补算和重新调查均不自动采信新文件',async t=>{
  const {workspace,file,data,dir}=await setup(t)
  const sample=file.samples[0]!
  const previous=structuredClone(sample)
  await rename(sample.file.path,join(dir,'old.dmp'))
  for(const replaced of [false,true]) {
    if(replaced)await writeFile(sample.file.path,data,{flag:'wx'})
    for(const op of ['fingerprint','retry','relink']) {
      const result=await workspace.request({op,sample:sample.id})
      assert.equal(result.ok,false,result.detail)
      assert.doesNotMatch(result.detail??'',/禁止自动选择/)
      assert.equal(sample.epoch,previous.epoch)
      assert.equal(sample.file.sha256,'')
      assert.equal(sample.actions.hash,undefined)
      assert.deepEqual(sample.stacks,previous.stacks)
      assert.deepEqual(sample.open,previous.open)
    }
  }
})

test('第二份样本取消只影响本次指纹，先前已完成的指纹和局部证据可回放，补算也可再次停止',async t=>{
  const {workspace,file,cancelNext}=await setup(t,1024*1024,'B')
  const a=file.samples[0]!,b=file.samples[1]!
  assert.deepEqual(file.samples.map(s=>s.status),['partial','partial'])
  assert.equal(a.file.sha256.length,64)
  assert.equal(b.file.sha256,'')
  const beforeA=structuredClone(a),beforeB=structuredClone(b)
  cancelNext.enabled=true
  const stopped=await workspace.request({op:'fingerprint',sample:'B'})
  assert.match(stopped.detail??'',/已停止/)
  assert.deepEqual(a,beforeA)
  assert.deepEqual(b,beforeB)
  assert.equal(file.evidence.at(-1)?.coverage,'cancelled')
  assert.equal(file.evidence.at(-1)?.target,'B')
  assert.ok((await workspace.request({op:'fingerprint',sample:'B'})).ok)
  assert.equal(b.file.sha256,a.file.sha256)
  assert.equal(current(file)!.pairs[0]!.kind,'duplicate')
  assert.deepEqual(file.samples.map(s=>s.status),['partial','partial'])
})

test('大文件指纹进度保留首末帧，连续分块不会每块都发全量快照',async t=>{
  const {workspace,events}=await setup(t,32*1024*1024)
  const result=await workspace.request({op:'fingerprint',sample:'A'})
  assert.equal(result.ok,true,result.detail)
  const ticks=events.filter(e=>e.target==='A'&&e.total===32*1024*1024)
  assert.equal(ticks[0]?.done,0)
  assert.equal(ticks.at(-1)?.done,32*1024*1024)
  assert.ok(ticks.length<8)
})
