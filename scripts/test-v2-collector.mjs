import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join,resolve } from 'node:path'
import { fixtureDump, windowsFixture } from './fixture-dump.mjs'
import { EnginePool } from '../src/main/v2/bridge.ts'
import { Journal, addSample, newCase } from '../src/main/v2/journal.ts'
import { Collector } from '../src/main/v2/collector.ts'
import { inspect } from '../src/main/v2/files.ts'
import { current } from '../src/shared/v2/case.ts'

const pool=new EnginePool({exe:resolve('resources/native/dump-engine.exe')})
const dir=await mkdtemp(join(tmpdir(),'kda-v2-collector-'))
const signal=new AbortController().signal
async function analyze(buffers){
  const file=newCase('仅合成测试')
  const journal=new Journal(file)
  const collector=new Collector(journal,{pool})
  for(const b of buffers){
    const path=join(dir,file.id+' 快照 '+file.samples.length+'.dmp')
    await writeFile(path,b)
    addSample(file,await inspect(path))
  }
  await collector.initial(file.samples,signal)
  for(const [i,s] of file.samples.entries()){
    assert.ok(s.open,s.error)
    assert.equal(s.file.sha256.length,64)
    assert.deepEqual(await readFile(s.file.path),buffers[i])
    assert.equal(s.moduleCoverage,'complete')
    assert.equal(s.modules.length,s.moduleCount)
    assert.ok(s.stacks.length>0)
  }
  for(const e of file.evidence)assert.equal(e.bytes,Buffer.byteLength(journal.raw(e.id)))
  return {file,journal,collector}
}
try {
  const {file,collector,journal}=await analyze([fixtureDump(),fixtureDump({conflict:true}),fixtureDump({noOwner:true})])
  const evidence=current(file)
  assert.deepEqual(evidence.findings.map(f=>f.level),['direct','conflict','limited'])
  assert.equal(evidence.findings[0].candidates[0].name,'ExampleIO.sys')
  assert.equal(evidence.findings[0].candidates[0].role,'site')
  assert.equal(evidence.findings[1].candidates[0].role,'possibleVictim')
  assert.equal(evidence.findings[2].candidates.length,0)
  assert.equal(evidence.pairs[0].kind,'unknown')
  const sample=file.samples[0]
  const instance=file.evidence.find(e=>e.id===sample.open.ref).instance
  assert.ok(instance)
  const step=await collector.run({sample:'A',op:'threads'},'核对线程覆盖',signal)
  assert.equal(step.source,'new')
  assert.equal(file.evidence.at(-1).instance,instance)
  assert.ok(sample.threads)
  const cached=await collector.run({sample:'A',op:'threads'},'再次解释',signal)
  assert.deepEqual(cached.refs,step.refs)
  assert.equal(cached.source,'existing')
  pool.close()
  const previous=file.evidence.length
  const extra=await collector.run({sample:'A',op:'module',moduleId:'m1'},'核实版本',signal)
  assert.equal(extra.source,'new')
  assert.equal(file.evidence[previous].op,'reopen')
  assert.notEqual(file.evidence[previous].instance,instance)
  assert.equal(JSON.parse(journal.raw(extra.refs[0])).response.data.modules[0].name,'ExampleIO.sys')
  assert.ok(extra.refs.every(r=>r!==sample.fault.ref))
  await collector.resymbol(sample,['m1'],signal,'测试符号代变更')
  assert.equal(sample.epoch,2)
  assert.equal(sample.symbols.length,1)
  assert.notEqual(sample.fault.ref,evidence.findings[0].refs[1])
  assert.equal(current(file).findings[0].level,'direct')
  assert.deepEqual(await readFile(sample.file.path),fixtureDump())
  pool.close()
  const second=await analyze([fixtureDump(),fixtureDump(),windowsFixture('power')])
  assert.equal(current(second.file).pairs[0].kind,'duplicate')
  const p=second.file.samples[2]
  assert.equal(p.power.value.subtype,3)
  assert.equal(BigInt(p.power.value.irp),BigInt(p.open.value.args[3]))
  assert.equal(p.power.value.layers.length,0)
  assert.equal(current(second.file).findings[2].level,'limited')
  assert.ok(current(second.file).findings[2].gaps.some(g=>g.includes('栈层')))
  console.log('V2 真实 DbgEng · 6 份生成的 x64 文件通过，覆盖 0x7E 现场、反例、缺失、同一文件、0x9F 缺符号、重开、追加、重载及原件字节不变')
}finally{
  pool.close()
  await rm(dir,{recursive:true,force:true,maxRetries:6})
}
