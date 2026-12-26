import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { Readable } from 'node:stream'
import { join } from 'node:path'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { requestShape, Workspace, type Host } from '../src/main/v2/workspace'
import { current, type CaseFile, type IndexRow, type PermissionPreview } from '../src/shared/v2/case'
import { Collector } from '../src/main/v2/collector'
import { addSample, Journal, newCase, summary } from '../src/main/v2/journal'
import { exerciseOpen } from '../src/main/v2/replay'
import { SymbolManagement } from '../src/main/v2/symbol-management'
import { symbolHttp } from '../src/main/v2/symbol-source/network'
import { ModelGateway } from '../src/main/v2/models'
import { Vault } from '../src/main/v2/vault'
import { allowance, simulatedGateway } from '../scripts/v2-harness'

const host:Host={
  choose:async()=>[],output:async()=>true,locate:()=>{},license:async()=>{},enhance:async()=>undefined
}
const keyring={seal:(s:string)=>Buffer.from(s),open:(b:Uint8Array)=>Buffer.from(b).toString()}
test('复测历史准确记录范围、实际结果和次数，不把缺失或蓝屏改写为未复现',async t=>{
  const w=new Workspace('',new Vault<CaseFile,IndexRow>(':memory:'),new ModelGateway({directory:''}),host,()=>{})
  t.after(()=>w.close())
  assert.ok((await w.request({op:'demo',branch:'similar'})).ok)
  const file=w.snapshot().file!
  const original=current(file)!.pairs
  const common={build:'内部构建号',scene:'实验机编号',note:'私有材料',runs:12}
  for(const [outcome,target,text] of [
    ['pass','A','样本 A · 到达目标未复现 12 次'],
    ['crash','B','样本 B · 复现蓝屏 12 次'],
    ['notReached','C','样本 C · 未到达目标路径 12 次'],
    ['missing','all','全案 · 结果缺失 12 次']
  ] as const){
    const trial=await w.request({op:'trial',entry:{...common,target,outcome}})
    assert.ok(trial.ok)
    const change=current(file)!.changes.join(' ')
    assert.ok(change.includes(text),change)
    assert.ok(change.includes(trial.ref!))
    assert.doesNotMatch(change,/单次|内部构建号|实验机编号|私有材料/)
    assert.deepEqual(current(file)!.pairs,original)
  }
  assert.equal((await w.request({op:'trial',entry:{...common,target:'all',outcome:''}})).ok,false)
})
test('案件闭环 · 初查、联合补证、复测、历史重开、独立报告与删除',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'kda-workspace-'))
  let copied='',exported=''
  const start=()=>new Workspace(dir,new Vault<CaseFile,IndexRow>(join(dir,'file.sqlite'),keyring),
    new ModelGateway({directory:dir}),{...host,output:async(op,data)=>{if(op==='copy')copied=data;else exported=data;return true}},()=>{})
  let w=start()
  t.after(async()=>{w.close();await rm(dir,{recursive:true,force:true,maxRetries:4})})
  const initial=w.request({op:'demo',branch:'counterexample'})
  const blocked=await w.request({op:'home'})
  assert.equal(blocked.ok,false)
  assert.equal((await initial).ok,true)
  const {file}=w.snapshot()
  assert.equal(w.snapshot().temporary,false)
  assert.equal(current(file!)?.version,1)
  assert.equal((await w.request({op:'rename',title:'测试案件 31'})).ok,true)
  assert.equal((await w.request({op:'ask',input:{scope:'all',goal:'找反例',strategy:'D3',method:'local'}})).ok,true)
  const judgment=current(file!)!
  assert.equal(judgment.pairs[2]?.kind,'separate')
  const trial=await w.request({op:'trial',entry:{target:'B',build:'31',scene:'S4',note:'用户输入安全标记',runs:30,outcome:'pass'}})
  assert.equal(trial.ok,true)
  const caseId=file!.id
  assert.ok(w.raw(caseId,trial.ref!).includes('用户输入安全标记'))
  assert.throws(()=>w.raw(randomUUID(),trial.ref!))
  assert.equal((await w.request({op:'export',options:{},version:judgment.version})).ok,false)
  const report=w.report(caseId,{})
  assert.ok((await w.request({op:'export',caseId,token:report.token})).ok)
  assert.equal((await w.request({op:'copy',caseId,token:report.token})).ok,false)
  const next=w.report(caseId,{})
  assert.ok((await w.request({op:'copy',caseId,token:next.token})).ok)
  assert.equal(copied,report.summary)
  assert.equal(exported,report.html)
  assert.doesNotMatch(exported,/用户输入安全标记|AsterFlt/i)
  assert.match(exported,/分查/)
  w.close()
  w=start()
  assert.equal(w.snapshot().history[0]!.title,'测试案件 31')
  assert.equal(w.snapshot().file,null)
  assert.ok((await w.request({op:'open',id:file!.id})).ok)
  assert.equal(w.snapshot().file?.turns.length,1)
  assert.ok(w.raw(caseId,trial.ref!).includes('用户输入安全标记'))
  assert.ok((await w.request({op:'remove',id:file!.id})).ok)
  assert.equal(w.snapshot().history.length,0)
  assert.throws(()=>w.raw(caseId,trial.ref!))
  assert.equal((await w.request({op:'open',id:file!.id})).ok,false)
})
test('受限调用 · 禁止任意文件路径、命令、伪造授权和跨案 ID，取消时结算一次',async t=>{
  const {model,bodies,close}=await simulatedGateway()
  t.after(close)
  const w=new Workspace('',new Vault<CaseFile,IndexRow>(':memory:'),model,host,()=>{})
  t.after(()=>w.close())
  assert.equal(w.snapshot().temporary,true)
  for(const req of [{op:'open',id:'..'},{op:'pick',append:false,path:'hidden'},{op:'export',options:{raw:true},version:0},
    {op:'tool',action:{op:'execute',sample:'A'}},{op:'configure',profile:{token:'x'}},{op:'consent',id:'abc',allow:true}])
    assert.equal((await w.request(req)).ok,false)
  await w.request({op:'demo',branch:'partial'})
  const ask=w.request({op:'ask',input:{goal:'比较',scope:'all',grant:allowance,method:'model',strategy:'D3'}})
  for(let i=0;!w.snapshot().preview&&i<50;i++) await new Promise(r=>setTimeout(r,10))
  assert.ok(w.snapshot().preview?.payload)
  assert.equal((await w.request({op:'consent',id:w.snapshot().file!.id,allow:true})).ok,false)
  await w.request({op:'cancel'})
  await ask
  assert.equal(bodies.length,0)
  assert.equal(w.snapshot().preview,undefined)
  assert.equal(w.snapshot().file?.turns.length,1)
  assert.match(w.snapshot().file!.turns[0]!.stop,/取消/)
  assert.equal(w.snapshot().file?.grant,undefined)
})

test('导出只消费一次同案同内容的最后预览，旧编号和相同判断版本不能跨案复用',async t=>{
  const vault=new Vault<CaseFile,IndexRow>(':memory:')
  const sent:string[]=[]
  let success=true
  let refresh=false,refreshedToken=''
  const w:Workspace=new Workspace('',vault,new ModelGateway({directory:''}),{
    ...host,output:async(_kind,text,signal)=>{
      assert.ok(signal&&!signal.aborted)
      sent.push(text)
      return success
    }
  },state=>{
    if(refresh&&state.task&&state.file){
      refresh=false
      refreshedToken=w.report(state.file.id,{}).token
    }
  })
  t.after(()=>w.close())
  await w.request({op:'demo',branch:'partial'})
  const a=w.snapshot().file!.id
  const older=w.report(a,{names:true})
  const active=w.report(a,{})
  const submit=(caseId:string,token:string)=>w.request({op:'copy',caseId,token})
  assert.equal((await submit(a,older.token)).ok,false)
  assert.equal((await submit(randomUUID(),active.token)).ok,false)
  assert.equal((await w.request({op:'copy',caseId:a,token:active.token,options:{notes:true}})).ok,false)
  refresh=true
  assert.equal((await submit(a,active.token)).ok,true)
  assert.equal(refreshedToken,active.token)
  assert.deepEqual(sent,[active.summary])
  const first=w.report(a,{})
  await w.request({op:'demo',branch:'similar'})
  const b=w.snapshot().file!.id
  assert.notEqual(a,b)
  assert.equal(current(w.snapshot().file!)!.version,first.version)
  assert.throws(()=>w.raw(a,'E001'),/案件/)
  assert.throws(()=>w.report(a,{}),/案件/)
  assert.ok(w.raw(b,'E001'))
  assert.equal((await submit(b,first.token)).ok,false)
  await w.request({op:'open',id:a})
  assert.equal((await submit(a,first.token)).ok,false)
  const second=w.report(a,{})
  await w.request({op:'ask',input:{scope:'A',goal:'为什么这样判断',strategy:'D3',method:'local'}})
  assert.equal(current(w.snapshot().file!)!.version,second.version)
  assert.equal((await submit(a,second.token)).ok,false)
  assert.equal(sent.length,1)
  success=false
  const cancelled=w.report(a,{})
  await submit(a,cancelled.token)
  assert.equal((await submit(a,cancelled.token)).ok,false)
  assert.deepEqual(sent,[active.summary,cancelled.summary])
})

function symbolCase() {
  const file=newCase('符号审计合成场景')
  const s=addSample(file,{path:'',name:'private-source.dmp',bytes:0,modified:0,stamp:'',sha256:''})
  s.open={ref:'E001',value:exerciseOpen('A')}
  s.moduleCoverage='complete'
  s.status='partial'
  s.modules=[{
    id:'m0',index:0,name:'ntoskrnl.exe',base:'0x1000',end:'0x201000',size:0x200000,timestamp:0x12345678,
    loaded:true,attempted:false,checksum:0,symbolState:'deferred',symbolType:'deferred',expectedFrom:'dump',
    pdbName:'ntkrnlmp.pdb',pdbGuid:'1'.repeat(32),pdbAge:1,candidatePdbPath:'private-candidate.pdb',actualPdbGuid:'2'.repeat(32)
  }]
  const vault=new Vault<CaseFile,IndexRow>(':memory:')
  vault.create(file,summary(file))
  const journal=new Journal(file,vault)
  const collector=new Collector(journal)
  return {s,file,vault,journal,collector}
}

for(const kind of ['pdb','image'] as const)test('公共符号 '+kind+' · 发起前持久化授权，关联失败结果且不记录私有候选',async t=>{
  const {s,file,vault,journal,collector}=symbolCase()
  if(kind==='image'){
    const nt=s.modules[0]!
    delete nt.pdbGuid
    delete nt.pdbAge
    delete nt.pdbName
    delete nt.expectedFrom
  }
  const cache=await mkdtemp(join(tmpdir(),'kda-approval-'))
  t.after(async()=>{vault.close();await rm(cache,{recursive:true,force:true})})
  const previews:PermissionPreview[]=[]
  const management=new SymbolManagement(collector,cache,async preview=>{previews.push(preview);return true},()=>{})
  let beforeRequest:CaseFile|undefined
  const network=t.mock.method(symbolHttp,'get',async()=>{
    beforeRequest=vault.load(file.id)
    return Object.assign(Readable.from([]),{statusCode:404,headers:{},complete:true}) as unknown as IncomingMessage
  })
  const operation=management.public(s,new AbortController().signal)
  if(kind==='pdb')await assert.rejects(operation,/没有通过/)
  else assert.match(await operation,/未取得/)
  assert.equal(network.mock.callCount(),1)
  assert.equal(previews.length,1)
  assert.equal(previews[0]?.kind,kind)
  assert.deepEqual(previews[0]?.symbolScope,{target:s.id,epoch:s.epoch})
  assert.doesNotMatch(previews[0]!.payload,/target|epoch|private-source/)
  assert.equal(beforeRequest?.evidence.length,1)
  const approval=beforeRequest!.evidence[0]!
  assert.equal(approval.op,'symbol-consent')
  const row=JSON.parse(vault.raw(file.id,approval.id,approval))
  assert.equal(row.caseId,file.id)
  assert.equal(row.target,s.id)
  assert.equal(row.epoch,s.epoch)
  assert.deepEqual(row.preview,previews[0])
  assert.match(row.preview.destination,/msdl\.microsoft\.com/)
  const end=vault.load(file.id).evidence[1]!
  assert.equal(end.coverage,'failed')
  const result=JSON.parse(journal.raw(end.id))
  assert.equal(result.approvalRef,approval.id)
  assert.equal(result.status,'not-found')
  assert.doesNotMatch(JSON.stringify([row,result]),/private-source|private-candidate|22222222222222222222222222222222/)
})

test('同案目录只从已授权索引选择，主进程核对来源、目标及两次视图，拒绝后不读取',async t=>{
  const {s,file,vault,collector}=symbolCase()
  t.after(()=>vault.close())
  const b=addSample(file,{...s.file,name:'other.dmp'})
  b.open={ref:'E002',value:exerciseOpen('B')}
  const root=join(tmpdir(),'kda-synthetic-symbols')
  s.roots=[root]
  s.publicRoots=[join(tmpdir(),'kda-not-private')]
  const request={op:'reuseRoot',caseId:file.id,sample:b.id,source:s.id,index:0,sourceEpoch:s.epoch,epoch:b.epoch} as const
  assert.ok(requestShape.safeParse(request).success)
  for(const extra of [{path:root},{index:20},{index:-1},{sourceEpoch:0},{source:'all'}])
    assert.equal(requestShape.safeParse({...request,...extra}).success,false)
  const previews:PermissionPreview[]=[]
  let approve=()=>false
  const management=new SymbolManagement(collector,'',async preview=>{previews.push(preview);return approve()},()=>{})
  const applied=t.mock.method(management,'configure',async()=>{})
  const signal=new AbortController().signal
  for(const extra of [{caseId:'stale'},{sample:s.id},{source:b.id},{epoch:2},{sourceEpoch:2},{index:1}])
    await assert.rejects(management.reuse(b,{...request,...extra},signal),/目录|样本/)
  b.roots=[root.toUpperCase()]
  await assert.rejects(management.reuse(b,request,signal),/目录/)
  b.roots=[]
  assert.equal(previews.length,0)
  await management.reuse(b,request,signal)
  assert.equal(previews[0]!.kind,'localRoot')
  assert.equal(previews[0]!.payload,root)
  assert.deepEqual(previews[0]!.symbolScope,{target:b.id,epoch:b.epoch})
  assert.equal(file.evidence.length,0)
  approve=()=>{s.roots=[join(tmpdir(),'kda-other')];return true}
  await assert.rejects(management.reuse(b,request,signal),/目录/)
  s.roots=[root]
  approve=()=>{b.epoch++;return true}
  await assert.rejects(management.reuse(b,request,signal),/目录/)
  assert.equal(applied.mock.callCount(),0)
  b.epoch=request.epoch
  approve=()=>true
  await management.reuse(b,request,signal)
  assert.equal(applied.mock.callCount(),1)
  assert.equal(applied.mock.calls[0]!.arguments[0],b)
  assert.deepEqual(applied.mock.calls[0]!.arguments[1],[root])
  assert.equal(file.evidence[0]?.op,'root-consent')
  assert.equal(file.evidence[0]?.target,'B')
  assert.equal(s.epoch,1)
})

test('授权被拒绝、预览后标识变更或本地收据无法持久化时均不会联网',async t=>{
  const {s,vault,journal,collector}=symbolCase()
  const cache=await mkdtemp(join(tmpdir(),'kda-approval-'))
  t.after(async()=>{vault.close();await rm(cache,{recursive:true,force:true})})
  const network=t.mock.method(symbolHttp,'get',()=>{throw new Error('禁止访问网络')})
  const invoke=(confirm:()=>Promise<boolean>)=>
    new SymbolManagement(collector,cache,confirm,()=>{}).public(s,new AbortController().signal)
  assert.match(await invoke(async()=>false),/未向微软/)
  await assert.rejects(invoke(async()=>{s.modules[0]!.pdbAge=2;return true}),/样本已变更/)
  t.mock.method(journal,'save',()=>{throw new Error('模拟持久化失败')})
  await assert.rejects(invoke(async()=>true),/持久化失败/)
  assert.equal(network.mock.callCount(),0)
})
