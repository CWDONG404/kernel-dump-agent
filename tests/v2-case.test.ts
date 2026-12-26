import test from 'node:test'
import assert from 'node:assert/strict'
import { Collector, allowed } from '../src/main/v2/collector'
import { addSample, Journal } from '../src/main/v2/journal'
import { createExercise } from '../src/main/v2/replay'
import { revise } from '../src/main/v2/judgment'
import { current, type Action } from '../src/shared/v2/case'
const signal=new AbortController().signal
for(const [branch,expected] of [['counterexample','separate'],['similar','joint'],['partial','unknown']] as const) {
  test('H7 · '+branch+' 的处置必须取决于新读到的交接证据',async()=>{
    const file=createExercise(branch)
    const journal=new Journal(file)
    const collector=new Collector(journal)
    await collector.initial(file.samples,signal)
    const initial=current(file)!
    assert.deepEqual(initial.pairs.map(p=>p.kind),['unknown','unknown','similar'])
    assert.equal(file.samples[1]!.waits,undefined)
    assert.equal(file.samples[2]!.waits,undefined)
    assert.ok(file.evidence.every(e=>e.source==='replay'))
    const before=JSON.stringify(initial)
    const b=await collector.run({sample:'B',op:'wait'},'核实等待',signal)
    assert.equal(b.source,'replay')
    assert.equal(revise(file,'查 B').pairs[2]!.kind,'similar')
    const c=await collector.run({sample:'C',op:'wait'},'提出反例',signal)
    const last=revise(file,'查 C')
    assert.deepEqual(last.pairs.map(p=>p.kind),['unknown','unknown',expected])
    assert.ok([...b.refs,...c.refs].every(r=>last.pairs[2]!.refs.includes(r)))
    assert.equal(last.pairs[0]!.refs.includes(c.refs[0]!),false)
    assert.equal(JSON.stringify(initial),before)
    const count=file.evidence.length
    assert.equal((await collector.run({sample:'C',op:'wait'},'只解释',signal)).source,'existing')
    assert.equal(file.evidence.length,count)
    assert.equal(revise(file,'无变化').version,last.version)
    assert.equal(file.samples[0]!.waits?.value.state,'unknown')
    assert.ok(file.evidence.every(e=>journal.raw(e.id).length))
    assert.throws(()=>journal.raw('E999999'),/当前案件/)
    assert.throws(()=>addSample(file,file.samples[0]!.file),/最多/)
  })
}
test('调查动作受样本、子型、已核实对象和参数约束',async()=>{
  const file=createExercise('similar'), collector=new Collector(new Journal(file))
  await collector.initial(file.samples,signal)
  const A=file.samples[0]!
  for(const a of [
    {op:'threads',sample:'B'}, {op:'stack',sample:'A',threadId:'t9'},
    {op:'power',sample:'A',extra:'hidden'}, {op:'exception',sample:'A'},
    {op:'module',moduleId:'m198',sample:'A'}, {op:'lookup',sample:'A',moduleId:'m2',kind:'field',name:'_IRP'},
    {op:'lookup',sample:'A',moduleId:'m0',kind:'symbol',name:'!unsafe;alias'},
    {op:'threads',sample:'A',offset:700}, {op:'wait',sample:'A'}
  ])assert.throws(()=>allowed(A,a as Action,false))
  assert.doesNotThrow(()=>allowed(A,{op:'lookup',sample:'A',moduleId:'m0',kind:'field',name:'_IRP',field:'Type'},false))
})
