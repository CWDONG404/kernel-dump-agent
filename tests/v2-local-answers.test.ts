import assert from 'node:assert/strict'
import { test } from 'node:test'
import { addSample, Journal, newCase } from '../src/main/v2/journal'
import { revise } from '../src/main/v2/judgment'
import { interpret } from '../src/main/v2/reasoning'
import type { Experiment, Scope, Target, Turn } from '../src/shared/v2/case'
import type { NativeModule } from '../src/shared/v2/native'

// 只构造原生结构化观测，不使用带预设答案的练习分支，不打开转储或访问模型。
function fixture() {
  const file=newCase('合成回答核对')
  const journal=new Journal(file)
  function native(target:Target,op:string,replaces?:string) {
    return journal.add(target,{op,source:'dbgeng',title:op,detail:'',coverage:'complete',replaces},{op}).id
  }
  function sample(name:string,conflict=false) {
    const s=addSample(file,{path:'',name:'',modified:0,sha256:'',bytes:0,stamp:''})
    s.status='ready'
    s.open={ref:native(s.id,'open'),value:{architecture:'x64',code:0x7e,dumpClass:'Small',build:1234,
      args:['0x1','0x1034','0x2034','0x3034'],loaded:1,unloaded:0,processors:1,symbolPath:''}}
    const m:NativeModule={id:'m0',name,index:0,base:'0x1000',end:'0x2000',size:0x1000,loaded:true,
      symbolType:'',attempted:false,symbolState:'deferred',timestamp:12,checksum:3}
    s.modules=[m]
    s.moduleRefs={m0:native(s.id,'modules')}
    s.moduleCoverage='complete'
    s.fault={ref:native(s.id,'fault'),value:{mapping:'unique',moduleId:'m0',module:name,ip:'0x1034',rva:'0x34',
      exceptionRecord:'match',contextIP:conflict?'mismatch':'match'}}
    return s
  }
  const a=sample('Site.sys')
  const b=sample('Conflict.sys',true)
  revise(file,'初查')
  function ask(goal:string,scope:Scope='A') {
    const turn:Turn={id:'turn',at:'',scope,method:'local',strategy:'D3',startVersion:1,endVersion:1,goal,actions:0,
      elapsedMs:0,calls:0,hypotheses:[],refs:[],steps:[],answer:'',stop:''}
    const result=interpret(file,turn)
    assert.equal(new Set(result.refs).size,result.refs.length)
    for(const ref of result.refs) {
      const e=file.evidence.find(e=>e.id===ref)
      assert.ok(e)
      if(scope!=='all')assert.equal(e.target,scope)
    }
    return result
  }
  function trial(target:Scope,outcome:Experiment['outcome'],build='2.0.1') {
    const entry=journal.add(target,{op:'experiment',source:'manual',coverage:'complete',title:'复测',detail:''},{outcome})
    file.experiments.push({id:entry.id,ref:entry.id,target,outcome,at:entry.at,build,scene:'恢复',runs:12,note:'未授权原文'})
    return entry
  }
  function reload() {
    const previous=a.moduleRefs.m0!
    const before=a.modules[0]!
    const after:NativeModule={...before,symbolState:'matched',hasTypes:true}
    a.epoch++
    a.open={ref:native('A','open'),value:a.open!.value}
    const ref=native('A','reload',previous)
    a.symbols.push({at:'',moduleId:'m0',before,after,status:'已匹配',ref,detail:''})
    a.modules=[after]
    a.moduleRefs={m0:ref}
    a.fault={ref:native('A','fault'),value:{...a.fault!.value,symbol:'Site!Read'}}
    revise(file,'重新核实符号')
    return {ref,previous,entry:file.evidence.find(e=>e.id===ref)!}
  }
  return {file,journal,a,b,ask,trial,reload}
}

test('全案受害者提问逐份列出证据与可证伪的解释，比较问题仍保留成对回答',()=>{
  const {a,b,ask}=fixture()
  const result=ask('如果是受害者','all')
  assert.match(result.answer,/A · Site\.sys 可能只是受影响方/)
  assert.match(result.answer,/同一对象.*写入和释放/)
  assert.match(result.answer,/B · Conflict\.sys .*冲突本身不能证明/)
  assert.doesNotMatch(result.answer,/A \/ B/)
  assert.ok(result.refs.includes(a.fault!.ref)&&result.refs.includes(b.fault!.ref))
  assert.match(ask('请推翻两份蓝屏是共同机制的判断','all').answer,/A \/ B/)
  assert.match(ask('哪一份最有价值','all').answer,/优先检查 B.*冲突.*取证顺序/)
})

test('不能把问题中未见的名称替换为首位候选，调查中断也不沿用旧结论',()=>{
  const {a,ask}=fixture()
  assert.match(ask('如果是 OtherSite.sys 受害者呢').answer,/没有足以关联指定模块/)
  assert.doesNotMatch(ask('如果是 OtherSite.sys 受害者呢').answer,/Site\.sys/)
  assert.match(ask('如果是 SITE.sys 受害者呢').answer,/Site\.sys 可能只是受影响方/)
  a.status='cancelled'
  assert.match(ask('如果是受害者').answer,/没有完成/)
})

test('复测只认有凭据且关联当前范围的人工记录，区分蓝屏、同一机制、未复现和修复',()=>{
  const {ask,trial}=fixture()
  assert.match(ask('新版本还有问题吗').answer,/无法判断/)
  trial('all','crash','其他全案')
  trial('B','crash','其他样本')
  const pass=trial('A','pass')
  const before=ask('新版本还有问题吗')
  assert.deepEqual(before.refs,[pass.id])
  assert.match(before.answer,/人工复测.*未观察到蓝屏.*尚不能确认已经修复/)
  assert.doesNotMatch(before.answer,/其他全案|其他样本|未授权原文/)
  const crash=trial('A','crash')
  const after=ask('新版本还有问题吗')
  assert.match(after.answer,/仍观察到蓝屏.*尚不能确认.*同一机制/)
  assert.match(after.answer,/也有未复现记录/)
  assert.doesNotMatch(after.answer,/12 次蓝屏|蓝屏 12 次|%/)
  assert.deepEqual(after.refs,[pass.id,crash.id])
  crash.coverage='failed'
  assert.match(ask('新版本还有问题吗').answer,/已排除/)
  assert.deepEqual(ask('新版本还有问题吗').refs,[pass.id])
})

test('不按录入先后判断新旧版本，不把缺失或未到达路径当作通过',()=>{
  const {ask,trial}=fixture()
  const missing=trial('A','missing','3.0')
  const skipped=trial('A','notReached','3.0')
  trial('A','pass','2.0')
  assert.match(ask('新版本还有问题吗').answer,/多个构建.*录入先后/)
  const answer=ask('新版本 v3.0 还有问题吗')
  assert.match(answer.answer,/没有.*有效结果/)
  assert.match(answer.answer,/结果未保存/)
  assert.match(answer.answer,/未到达目标路径/)
  assert.doesNotMatch(answer.answer,/未观察到蓝屏|2\.0/)
  assert.deepEqual(answer.refs,[missing.id,skipped.id])
  assert.match(ask('新版本 3.0.1 还有问题吗').answer,/没有与指定版本对应/)
})

test('补符号回答追溯重载及前代依据，区分真实位置显示与责任结论，避免旧代污染',()=>{
  const {a,ask,reload}=fixture()
  const baseline=ask('补符号后变了什么')
  assert.match(baseline.answer,/没有可对照的符号重载记录/)
  const oldFault=a.fault!.ref
  const {ref,previous}=reload()
  const answer=ask('补符号后变了什么')
  assert.match(answer.answer,/由延迟加载变为已匹配.*现在有类型信息/)
  assert.match(answer.answer,/首条线索未变/)
  assert.match(answer.answer,/显示从.*Site!Read/)
  assert.match(answer.answer,/不能单独证明责任/)
  for(const id of [ref,previous,oldFault,a.fault!.ref])assert.ok(answer.refs.includes(id),id)
  a.epoch++
  assert.doesNotMatch(ask('重载符号后变了什么').answer,/已匹配|Site!Read/)
})

test('失败、无关上一代与单纯 PDB 身份核验均不能冒充成功重载',()=>{
  const {journal,a,b,ask,reload}=fixture()
  const {entry}=reload()
  entry.replaces=b.moduleRefs.m0
  assert.match(ask('补符号后变了什么').answer,/缺少可核验的前次依据/)
  entry.coverage='failed'
  assert.match(ask('补符号后变了什么').answer,/重载未成功/)
  assert.doesNotMatch(ask('补符号后变了什么').answer,/已匹配/)
  const e=journal.add('A',{source:'symbols',op:'verify',title:'候选 PDB',detail:'',coverage:'complete'},{})
  a.symbols.push({moduleId:'m0',ref:e.id,at:e.at,status:'',detail:''})
  const result=ask('补符号后变了什么')
  assert.match(result.answer,/通过了文件核验.*没有对应的重载/)
  assert.ok(result.refs.includes(e.id))
  e.coverage='failed'
  assert.match(ask('补符号后变了什么').answer,/未通过文件核验/)
})
