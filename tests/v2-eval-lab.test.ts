import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { main } from '../scripts/eval-lab'
import { tokenAudit } from '../scripts/eval-lab/budget'
import { limits } from '../src/main/v2/agent'
import { dataset } from '../scripts/eval-lab/dataset'
import { observe, type Observation } from '../scripts/eval-lab/evidence'
import { evaluate } from '../scripts/eval-lab/run'
import { rate, score, summarize, type Run } from '../scripts/eval-lab/score'
import { LabError, manifestSchema, parseArgs, sha, type Label } from '../scripts/eval-lab/schema'
import { addSample, Journal, newCase } from '../src/main/v2/journal'
import { revise } from '../src/main/v2/judgment'
import type { NativeModule } from '../src/shared/v2/native'

const example = {id:'C001',file:'文件 1.dmp',sha256:sha('file'),code:'0x7e',requires:['open'],withhold:false,
  root:{kind:'unknown'}}
const proof = {recordSha256:sha('control'),reviewSha256:sha('independent'),basis:'fix-revert'}
const confirmed = {kind:'driver',driver:'Origin.SYS',...proof}
const manifest = (...samples:unknown[]) => ({schema:1,revision:1,samples})
const label = (change:object={}):Label => manifestSchema.parse(manifest({...example,...change})).samples[0]!
const observed:Observation = {code:'0x7E', facts:['open'], ranked:['site.sys','another.sys','origin.sys'],site:'site.sys',
  strong:true,gaps:true,conflict:false,citations:{hits:3,total:3},supported:{hits:3,total:3}}
const localArgs = ['--local-model','http://127.0.0.1:11434/v1','--model','model:1','--allow-synthetic']

test('实验入口默认禁联网，严格区分清单和生成数据，拒绝含糊配置', async () => {
  assert.equal(typeof main,'function')
  assert.deepEqual(parseArgs([]),{mode:'generated',repeat:2,pin:undefined})
  const path = resolve('目录','test.json')
  assert.equal(parseArgs(['--manifest',path]).mode,'manifest')
  assert.equal(parseArgs(localArgs).mode,'generated')
  assert.deepEqual(parseArgs(['--public-cache']),{mode:'generated',repeat:2,pin:undefined,publicCache:true})
  for (const args of [
    ['--manifest','samples.json'],['--manifest','\\\\server\\share\\a.json'],['--manifest',path,'--allow-synthetic'],
    ['--manifest',path,...localArgs],['--manifest',path,'--public-cache'],['--public-cache','--public-cache'],
    ['--allow-synthetic'],localArgs.slice(0,4),localArgs.slice(0,2),
    ['--repeat','2','--repeat','3'],['--repeat','11'],['--repeat','2e0'],['--pin','0'],['--file','*.dmp'],
    ['--model','--allow-synthetic'],[...localArgs,'--allow-synthetic']
  ]) assert.throws(() => parseArgs(args),LabError)
  await assert.rejects(evaluate(['--manifest',path,...localArgs],new AbortController().signal),LabError)
})

test('模型只接受完整、明确授权的 127.0.0.1 和固定 /v1 路径', () => {
  for (const endpoint of ['localhost:11434','127.1:1','[::1]:3','127.0.0.1:0','127.0.0.1:99999',
    '127.0.0.1:11@elsewhere','127.0.0.1:123/path','127.0.0.1:123?x','127.0.0.1:123#',
    '127.0.0.1:123/a/..','127.0.0.1:080','127.0.0.1:2.evil','example.invalid:3100']) {
    assert.throws(() => parseArgs(['--local-model','http://'+endpoint+'/v1',...localArgs.slice(2)]),LabError)
  }
})

test('清单拒绝目录、链接语法、任意字段、重复身份与没有复核材料的确认标签', () => {
  for (const file of ['*.dmp','NUL.dmp','CON .dmp','./a.dmp','../b.dmp','a/b.dmp','a\\b.dmp',
    'b.dmp:other.dmp','http://example.invalid/b.dmp','b.txt','a\n.dmp']) {
    assert.throws(() => label({file}))
  }
  for (const change of [
    {root:{kind:'driver',driver:'NoProof.sys'}}, {root:{...confirmed,reviewSha256:proof.recordSha256}},
    {root:{...confirmed,recordSha256:example.sha256}}, {root:{kind:'unknown',driver:'X.sys'}},
    {root:{...confirmed,driver:'notdriver.dll'}}, {root:{...confirmed,basis:'stack'}},
    {site:'x.sys',withhold:true}, {code:'0x9F',site:'x.sys'}, {code:'0x9F',subtype:3,requires:['holder-thread']},
    {code:'0x9F',subtype:4,requires:['power-irp']}, {requires:['context-conflict'],followup:['context-match']},
    {code:'0x9F',subtype:4,requires:['holder-thread','parameter-thread-only']},
    {code:'0x9F',subtype:3,requires:['parameter-thread-match']},
    {requires:['open','open']},{requires:['open'],followup:['open']},{requires:[]},
    {publicSymbols:true},{apiKey:'fixture'},{model:'fixture'},{sha256:'abcd'},{id:'machine-name'}
  ]) assert.throws(() => label(change))
  const second = {...example,id:'C002',file:'B.dmp',sha256:sha('other')}
  for (const change of [{file:example.file.toUpperCase()},{id:example.id},{sha256:example.sha256.toUpperCase()}]) {
    assert.throws(() => manifestSchema.parse(manifest(example,{...second,...change})))
  }
})

test('自造数据生成确定、标签不声称根因，清单只打开列名文件且先严格核对摘要', async () => {
  const temp = await mkdtemp(join(tmpdir(),'kda-eval-test-'))
  const signal = new AbortController().signal
  try {
    const data = await dataset(parseArgs([]),temp,signal)
    assert.equal(data.records.length,6)
    assert.equal(data.records.every(r => r.label.root.kind === 'unknown'),true)
    assert.deepEqual(data.records.map(r => r.label.subtype),[undefined,undefined,undefined,3,4,4])
    assert.equal(data.revision,2)
    assert.deepEqual(data.records[4]!.label.followup,['holder-thread'])
    assert.deepEqual(data.records[5]!.label.followup,['parameter-thread-match','parameter-thread-only'])
    assert.notEqual(data.records[4]!.label.sha256,data.records[5]!.label.sha256)
    const pos=await readFile(join(temp,'C005.dmp')),neg=await readFile(join(temp,'C006.dmp'))
    assert.equal(pos[0x17800],6)
    assert.equal(neg[0x17800],3)
    neg[0x17800]=6
    assert.deepEqual(pos,neg)
    const path = join(temp,'test.json')
    const options = parseArgs(['--manifest',path])
    const first = data.records[0]!.label
    await writeFile(join(temp,'unlisted.dmp'),'故意无效，绝不能扫描')
    await writeFile(path,JSON.stringify(manifest(first)))
    if (process.platform !== 'win32') {
      await assert.rejects(dataset(options,temp,signal),LabError)
      return
    }
    const listed = await dataset(options,temp,signal)
    assert.equal(listed.records.length,1)
    assert.deepEqual(listed.records[0]!.label,first)
    await writeFile(path,JSON.stringify(manifest({...first,sha256:sha('changed')})))
    await assert.rejects(dataset(options,temp,signal),error =>
      error instanceof LabError && error.message.includes('C001') && !error.message.includes(temp))
  } finally { await rm(temp,{force:true,recursive:true,maxRetries:3}) }
})

test('先有现场，后有根因。未知标签不参与 Top-k，首名候选错误不等于断言错误', () => {
  const unknown = score(label({site:'SITE.sys'}),observed,observed,'normal')
  assert.equal(unknown.site,true)
  assert.deepEqual([unknown.top1,unknown.top3,unknown.wrongLead,unknown.wrongBlame],[null,null,null,null])
  const known = label({root:confirmed,site:'Site.sys'})
  const graded = score(known,observed,observed,'normal')
  assert.deepEqual([graded.site,graded.top1,graded.top3,graded.wrongLead,graded.wrongBlame],[true,false,true,true,null])
  const empty = score(known,observed,{...observed,ranked:[]},'normal')
  assert.deepEqual([empty.top1,empty.top3,empty.wrongLead],[false,false,null])
  const broken = score(known,observed,{...observed,supported:{hits:2,total:3}},'normal')
  assert.equal(broken.top3,false)
  const blamed = {...observed,assertedDriver:'site.sys'}
  assert.equal(score(known,observed,blamed,'normal').wrongBlame,true)
  assert.equal(score(known,observed,{...observed,assertedDriver:'origin.sys'},'normal').wrongBlame,false)
  const other = score(label({root:{...proof,kind:'non-driver'}}),observed,blamed,'normal')
  assert.deepEqual([other.top1,other.wrongBlame],[null,true])
  assert.deepEqual(rate([null,null]),{hits:0,total:0,ratio:null})
  assert.deepEqual(rate([true,null,false]),{hits:1,total:2,ratio:0.5})
})

test('正确停查要求已取得预登记证据，无过度判断、无证据损坏、无配额或技术中断', () => {
  const expected = label({withhold:true,code:'0x9F',subtype:4,followup:['holder-thread']})
  const seen:Observation = {...observed,code:'0x9F',subtype:4,site:undefined,strong:false}
  const done:Observation = {...seen,facts:['open','holder-thread','thread-list']}
  assert.equal(score(expected,seen,seen,'initial').correctStop,null)
  assert.equal(score(expected,seen,seen,'failed',true).correctStop,null)
  assert.equal(score(expected,seen,seen,'normal').correctStop,false)
  const r = score(expected,seen,done,'no-gain')
  assert.equal(r.correctStop,true)
  assert.equal(score(expected,seen,done,'no-gain',false,false).correctStop,false)
  assert.deepEqual(r.gainedRequired,['holder-thread'])
  assert.deepEqual(r.added,['holder-thread','thread-list'])
  for (const change of [{gaps:false},{strong:true},{assertedDriver:'fixture.sys'},{subtype:3},
    {citations:{hits:0,total:0}},{citations:{hits:1,total:2}},{supported:{hits:1,total:2}}]) {
    assert.equal(score(expected,seen,{...done,...change},'normal').correctStop,false)
  }
  for (const stop of ['limit','failed'] as const) assert.equal(score(expected,seen,done,stop).correctStop,false)
})

test('预算核对保留不完整回执，逐次与累计已知超额都不能被缺项抵消',()=>{
  const u=(inputTokens:number|null,outputTokens:number|null,totalTokens:number|null=null)=>({inputTokens,outputTokens,totalTokens})
  for(const rows of [
    [u(1000,1001),undefined],
    [u(14000,20),undefined,u(11000,null)],
    [null,u(null,null,27800)]
  ]) {
    const result=tokenAudit(rows,limits)
    assert.equal(result.tokenBudget,'overrun')
    assert.equal(result.inputTokens,null)
    assert.equal(result.outputTokens,null)
  }
  assert.equal(tokenAudit([],limits).tokenBudget,'unused')
  assert.equal(tokenAudit([null],limits).tokenBudget,'unverified')
  assert.equal(tokenAudit([u(10,50,61)],limits).tokenBudget,'unverified')
  assert.equal(tokenAudit([u(10,50,60)],limits).tokenBudget,'verified')
  assert.equal(tokenAudit([u(null,null,60)],limits).inputTokens,null)
})

function scene() {
  const file = newCase('自造结构化观测')
  const sample = addSample(file,{name:'',path:'',stamp:'',bytes:1024,modified:1,sha256:sha('file')})
  const journal = new Journal(file)
  function add(op:string,data:unknown) {
    return journal.add('A',{title:op,detail:op,source:'dbgeng',op,coverage:'complete'},
      {command:{op},response:{op,ok:true,complete:true,data}}).id
  }
  const m:NativeModule = {id:'m0',index:0,name:'Site.sys',loaded:true,timestamp:0,checksum:0,
    base:'0xffffc40000000000',end:'0xffffc40000001000',size:4096,symbolState:'deferred',symbolType:'',attempted:false}
  const o = {architecture:'x64' as const,code:0x7e,args:['0x0',m.base,'0x0','0x0'],loaded:1,unloaded:0,build:0,
    processors:1,dumpClass:'Small',symbolPath:''}
  const fault = {ip:m.base,mapping:'unique' as const,moduleId:m.id,contextIP:'match' as const,exceptionRecord:'match' as const}
  sample.open = {ref:add('open',o),value:o}
  sample.modules = [m]
  sample.moduleCount = 1
  sample.moduleCoverage = 'complete'
  sample.moduleRefs[m.id] = add('modules',{modules:[m]})
  sample.fault = {ref:add('fault',fault),value:fault}
  sample.status = 'ready'
  revise(file,'合成')
  return {file,sample,journal}
}

test('逐条校验原文摘要、目标和代次；引用存在但指向无关记录时不支撑候选', () => {
  const {file,sample,journal} = scene()
  assert.deepEqual(observe(journal).ranked,['site.sys'])
  const finding = file.judgments[0]!.findings[0]!
  const candidate = finding.candidates[0]!
  candidate.refs = [sample.open!.ref,sample.moduleRefs.m0!]
  const wrong = observe(journal)
  assert.equal(wrong.citations.hits,wrong.citations.total)
  assert.deepEqual(wrong.supported,{hits:0,total:1})
  assert.equal(wrong.site,undefined)
  for (const update of [{target:'B' as const},{epoch:9},{source:'model' as const},{op:'stack'}]) {
    const other = scene()
    Object.assign(other.file.evidence[2]!,update)
    assert.equal(observe(other.journal).citations.hits,2)
    assert.equal(observe(other.journal).supported.hits,0)
  }
  journal.pending.set(sample.open!.ref,'损坏')
  finding.refs.push('E999')
  assert.deepEqual(observe(journal).citations,{hits:2,total:4})
  const edge = scene()
  edge.sample.fault!.value.ip = edge.sample.modules[0]!.end
  assert.equal(observe(edge.journal).site,undefined)
})

test('合法 faultDetails 能替代 fault，缺少 operation 标记或原始细项时不继承现场依据', () => {
  for (const variant of ['ok','missing-detail','incomplete-payload','wrong-base','changed-address'] as const) {
    const {file,sample,journal}=scene()
    const prior=sample.fault!
    const value={...prior.value,detailed:true,access:'write' as const,accessAddress:'0x0',targetClass:'zero' as const,
      targetPage:'not_checked' as const,targetMapping:'missing' as const}
    const raw={...value,detailed:variant!=='incomplete-payload',ip:variant==='changed-address'?'0x41':value.ip}
    const entry=journal.add('A',{title:'细项',detail:'',source:'dbgeng',op:'faultDetails',coverage:'partial',
      replaces:variant==='wrong-base'?sample.open!.ref:prior.ref},
      {command:{op:'fault',detail:variant==='missing-detail'?undefined:'operation'},
        response:{op:'fault',ok:true,complete:false,data:raw}})
    sample.fault={value,ref:entry.id}
    revise(file,'复核访问目标')
    const seen=observe(journal)
    assert.equal(seen.facts.includes('fault'),variant==='ok',variant)
    assert.equal(seen.site,variant==='ok'?'site.sys':undefined,variant)
    assert.equal(seen.citations.hits===seen.citations.total,variant==='ok',variant)
  }
})

test('powerDetails 复核功耗子型、实际原始操作及请求，完成回调可支撑有限关联',()=>{
  for(const op of ['power','fault']) {
    const {file,sample,journal}=scene()
    function add(op:string,data:unknown) {
      return journal.add('A',{op,title:op,source:'dbgeng',detail:'',coverage:'complete'},
        {command:{op},response:{op,ok:true,complete:true,data}}).id
    }
    delete sample.fault
    const base=sample.modules[0]!
    const other={...base,name:'Other.sys',id:'m1',index:1,base:'0xffffc40000002000',end:'0xffffc40000003000'}
    sample.modules.push(other);sample.moduleCount=2
    sample.moduleRefs.m1=add('modules',{modules:[other]})
    const open={...sample.open!.value,code:0x9f,args:['0x3','0x10','0x20','0x30'],loaded:2}
    sample.open={value:open,ref:add('open',open)}
    const layer={index:1,current:true,major:0x16,minor:2,device:'0x10',driverStart:base.base,moduleId:base.id}
    const power={subtype:3,irp:'0x30',layers:[layer],devices:[],stackCount:1,currentLocation:1}
    const prior=add('power',power)
    const value={...power,detailed:true,layers:[{...layer,completionModuleId:other.id,
      completionMapping:'unique' as const,completionRoutine:other.base}]}
    const ref=journal.add('A',{op:'powerDetails',source:'dbgeng',title:'复查',detail:'',coverage:'complete',replaces:prior},
      {command:{op,detail:'operation'},response:{op,ok:true,complete:true,data:value}}).id
    sample.power={ref,value}
    revise(file,'复查电源操作')
    const seen=observe(journal)
    assert.equal(seen.facts.includes('power-irp'),op==='power')
    assert.equal(seen.facts.includes('active-layer'),op==='power')
    assert.equal(seen.citations.hits===seen.citations.total,op==='power')
    if(op==='power')assert.deepEqual(seen.supported,{hits:2,total:2})
  }
})

test('0x9F/4 当前 CPU 线程同址不能替代对象核验，已验证、同址和无关线程独立计分',()=>{
  for(const variant of ['same','forged-id','verified','other-address','wrong-page'] as const){
    const {file,sample:s,journal}=scene()
    delete s.fault
    const add=(op:string,data:unknown)=>journal.add('A',{op,title:op,source:'dbgeng',detail:'',coverage:'complete'},
      {command:{op},response:{op,ok:true,complete:true,data}}).id
    const pointer='0xffff800000002800'
    const open={...s.open!.value,code:0x9f,args:['0x4','0x258',pointer,'0x52']}
    s.open={value:open,ref:add('open',open)}
    const p={subtype:4,blockedThread:pointer,layers:[],devices:[],
      threadObject:variant==='verified'?'verified' as const:'unavailable' as const,
      threadId:variant==='verified'||variant==='forged-id'?'t0':undefined}
    s.power={value:p,ref:add('power',p)}
    const x={id:'t0',address:variant==='other-address'?'0xffff800000002a00':pointer,current:true}
    const page={threads:[x],scope:'current_only' as const,total:1,offset:0,nextOffset:null}
    const ref=add('threads',variant==='wrong-page'?{...page,threads:[]}:page)
    s.threads={value:page,ref};s.threadRefs={t0:ref}
    revise(file,'持锁对象核对')
    const got=new Set<string>(observe(journal).facts)
    assert.equal(got.has('holder-thread'),variant==='verified',variant)
    assert.equal(got.has('parameter-thread-match'),!['other-address','wrong-page'].includes(variant),variant)
    assert.equal(got.has('parameter-thread-only'),variant==='same',variant)
  }
})

test('重复运行只增加稳定性和成本样本，不重复计算准确率，未知 token 不伪造成零', () => {
  const root = label({root:confirmed})
  const row:Run = {id:'C001',round:1,strategy:'local',stop:'normal',status:'partial',candidateCount:3,
    initialMs:4,elapsedMs:5,calls:0,inputTokens:0,outputTokens:0,requestBytes:0,unsuccessfulChecks:0,budget:true,
    actions:[],result:score(root,observed,observed,'normal'),decision:'A',path:'steady'}
  const other = {...row,round:2,decision:'B',elapsedMs:11,inputTokens:null,
    result:score(root,observed,{...observed,ranked:['origin.sys']},'normal')}
  const stats = summarize([row,other])[0]!
  assert.deepEqual(stats.candidateTop1,{hits:0,total:1,ratio:0})
  assert.deepEqual(stats.candidateTop3,{hits:1,total:1,ratio:1})
  assert.equal(stats.stableDecision.ratio,0)
  assert.equal(stats.stablePath.ratio,1)
  assert.equal(stats.mean.elapsedMs,8)
  assert.equal(stats.mean.inputTokens,null)
  assert.equal(summarize([row])[0]!.stableDecision.ratio,null)
})
