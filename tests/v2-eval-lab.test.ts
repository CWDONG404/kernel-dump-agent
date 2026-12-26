import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { main } from '../scripts/eval-lab'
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
  for (const args of [
    ['--manifest','samples.json'],['--manifest','\\\\server\\share\\a.json'],['--manifest',path,'--allow-synthetic'],
    ['--manifest',path,...localArgs],['--allow-synthetic'],localArgs.slice(0,4),localArgs.slice(0,2),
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
    assert.equal(data.records.length,5)
    assert.equal(data.records.every(r => r.label.root.kind === 'unknown'),true)
    assert.deepEqual(data.records.map(r => r.label.subtype),[undefined,undefined,undefined,3,4])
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
  assert.deepEqual(r.gainedRequired,['holder-thread'])
  assert.deepEqual(r.added,['holder-thread','thread-list'])
  for (const change of [{gaps:false},{strong:true},{assertedDriver:'fixture.sys'},{subtype:3},
    {citations:{hits:0,total:0}},{citations:{hits:1,total:2}},{supported:{hits:1,total:2}}]) {
    assert.equal(score(expected,seen,{...done,...change},'normal').correctStop,false)
  }
  for (const stop of ['limit','failed'] as const) assert.equal(score(expected,seen,done,stop).correctStop,false)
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
