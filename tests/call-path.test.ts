import { test } from 'node:test'
import assert from 'node:assert/strict'
import { argumentLabels } from '../src/shared/bugcheck'
import { issueSummary } from '../src/shared/brief'
import { buildLocalReport, redactReportForExport } from '../src/main/report'
import { renderReportHtml } from '../src/main/html-report'
import { withBrief } from '../src/main/session-view'
import { jointPlan, runJoint } from '../src/main/joint-diagnosis'
import type { Evidence } from '../src/shared/contracts'
import { evidence, fixedDump, fixedSettings } from './fixtures'

const row = (n:number, category:Evidence['category'],command:string,content:string) =>
  evidence({id:'ev-00'+n,category,command,content,redactedContent:''})
const pool = row(1,'bugcheck','ReadBugCheckData','Bugcheck code 000000C2\nArguments 0000000000000099 ffffa20000001118 0 0')
const images = row(2,'modules','lm t n',[
  'fffff900`00010000 fffff900`00020000 TestSound TestSound.sys',
  'fffff900`00050000 fffff900`00060000 portcls portcls.sys',
  'fffff900`00100000 fffff900`00200000 nt ntkrnlmp.exe',
  'Unloaded modules:',
  'fffff900`00010000 fffff900`00020000 TestSound.sys'
].join('\n'))
const symbols = row(3,'symbols','KernelSymbols','Kernel symbols loaded')
const trace = row(4,'stack','kv',[
  'Child-SP RetAddr : Args to Child : Call Site',
  'ffffe300`00000010 fffff900`00101250 : 0 : nt!KeBugCheckEx',
  'Unable to load image C:\\Test\\TestSound.sys, Win32 error 0n2',
  'ffffe300`00000040 fffff900`00010980 : 0 : nt!ExFreePool+0x20',
  'ffffe300`00000080 fffff900`00010c40 : 0 : TestSound+0x980',
  'Unable to load image C:\\Test\\portcls.sys, Win32 error 0n2',
  'ffffe300`000000a0 fffff900`00052000 : 0 : TestSound+0xc40',
  'ffffe300`000000c0 fffff900`00110000 : 0 : portcls!PcNewMiniport+0x30'
].join('\n'))
const change=(r:Evidence,from:string,to:string)=>({...r,content:r.content.replace(from,to)})
const run = (...items:Evidence[])=>buildLocalReport('fixture',fixedDump,items)
const answer = {action:'finish',focus:'释放地址不满足常见对齐，先检查地址是否被改写。',insight:'若只在有负载时发生，转查负载相关的清理分支。',
  next:'固定版本和设备，对比音频空闲与持续播放时同一操作的蓝屏次数。'}

test('0xC2/99 将释放调用方、音频路径和地址对齐相互核对，避免把返回点写成故障指令',async()=>{
  const report=run(pool,images,symbols,trace)
  const brief=report.brief!
  assert.equal(report.bugcheck.name,'BAD_POOL_CALLER')
  assert.equal(brief.basis,'pool')
  assert.equal(brief.subject,'TestSound.sys')
  assert.equal(brief.phase,'audio_free')
  assert.equal(brief.offset,'0x980')
  assert.equal(brief.confidence,'medium')
  assert.match(brief.cause,/音频驱动.*地址无效/)
  assert.match(brief.limit,/不能判定重复释放/)
  assert.match(issueSummary(report),/释放调用返回点/)
  assert.match(issueSummary(report),/16 字节对齐/)
  assert.match(issueSummary(report),/连续 2 帧/)
  assert.doesNotMatch(issueSummary(report),/指令落在|确认为根因/)
  assert.equal(argumentLabels('0xC2','0x99')[1],'待释放地址')
  assert.deepEqual(jointPlan(report)?.flags,{stop:'0xc2',location:'pool',phase:'audio_free',pool_type:'0x99',caller_match:true,alignment_match:false})
  let calls=0
  const response=await runJoint({report,model:'test',settings:fixedSettings,signal:new AbortController().signal,onStep:async()=>{},
    ask:async body=>{
      calls++
      assert.doesNotMatch(body,/TestSound|portcls|0x980|0xc40|fff[a-f0-9]{4}|\.sys\b|\.dmp|ev-00|ADDR_/i)
      assert.deepEqual(JSON.parse(JSON.parse(body).messages[1].content).available,[])
      return {value:answer,usage:{model:'test',providerId:'kimi-open-cn'}}
    }})
  assert.equal(calls,1)
  assert.equal(response.joint.focus,answer.focus)
  const html=renderReportHtml({...report,...response,source:'kimi'})
  assert.match(html,/释放调用返回点/)
  assert.ok(html.includes(answer.focus) && html.includes(answer.insight))
  assert.doesNotMatch(html,/ffffa20000001118|fffff900|Test\\\\|MEMORY\.DMP/)
  assert.equal(redactReportForExport(report).brief?.offset,'0x980')
})

test('释放地址只作数据，截断、缺符号、调用者不相邻、重叠、错偏移或仅有已卸载记录时拒绝提名',()=>{
  for (const sample of [
    [pool,images,trace],
    [pool,images,symbols,change(trace,'0x980','0x920')],
    [pool,images,symbols,change(trace,'0xc40','0xc41')],
    [pool,images,symbols,change(trace,'TestSound+0x980','nt!Other')],
    [pool,images,symbols,change(trace,'nt!ExFreePool','nt!OtherRoutine')],
    [pool,images,symbols,change(trace,'nt!ExFreePool','nt!ExFreePool\nUnrelated')],
    [pool,images,symbols,change(trace,'nt!KeBugCheckEx','nt!Other')],
    [pool,images,symbols,{...trace,content:trace.content+'\noutput truncated'}],
    [pool,images,symbols,trace,trace],
    [pool,change(images,'Unloaded modules:', 'fffff90000010000 fffff90000011000 Another Another.sys\nUnloaded modules:'),symbols,trace],
    [pool,{...images,content:'Unloaded modules:\n'+images.content},symbols,trace],
    [change(pool,'ffffa20000001118','fffff90000010980'),images,symbols],
    [pool,images,symbols,change(trace,'00010980','00020000')]
  ]){
    const report=run(...sample)
    assert.equal(report.brief?.subject,'暂时无法定位')
    assert.equal(report.brief?.offset,undefined)
  }
  const neutral=run(pool,images,symbols,change(trace,'00052000','00101000'))
  assert.equal(neutral.brief?.phase,'pool_free')
  assert.doesNotMatch(neutral.brief!.cause,/音频/)
  const aligned=run(change(pool,'1118','1120'),images,symbols,trace)
  assert.equal(jointPlan(aligned)?.flags.alignment_match,undefined)
  assert.doesNotMatch(issueSummary(aligned),/16 字节对齐/)
})

test('池错误的不同子类型不混用待释放地址或双重释放结论',()=>{
  for (const sub of ['06','07','33']){
    const report=run(change(pool,'0099','00'+sub),images,symbols,trace)
    assert.doesNotMatch(issueSummary(report),/16 字节对齐|地址无效/)
    if(sub==='33') assert.equal(report.brief?.basis,'none')
    else assert.match(report.brief!.cause,/重复释放/)
  }
})

test('重开旧报告在内存重算新字段，保留原记录且不调用 AI',()=>{
  const report=run(pool,images,symbols,trace)
  const old={...report,analyzerVersion:'0.4.0',bugcheck:{...report.bugcheck,name:'UNKNOWN_BUGCHECK'},
    brief:{...report.brief!,cause:'旧结论',subject:'暂时无法定位',basis:'none' as const}}
  const before=JSON.stringify(old)
  const fresh=withBrief(old,[{type:'state.changed',id:'state',sessionId:'fixture',phase:'state',timestamp:'',message:'当前停止码缺少可核对的事实，已在本机完成诊断'}])
  assert.equal(fresh.aiOutcome,'unsupported')
  assert.equal(fresh.bugcheck.name,'BAD_POOL_CALLER')
  assert.equal(fresh.brief?.subject,'TestSound.sys')
  assert.equal(fresh.refreshed,true)
  assert.equal(fresh.source,'local')
  assert.equal(JSON.stringify(old),before)
})

test('只有相邻驱动入口与加载路径才识别初始化，额外接收受限指令类别，同名卸载不会造成区间冲突',()=>{
  const fault=row(1,'bugcheck','ReadBugCheckData','Bugcheck code 7E\nArguments c0000096 fffff90000010980 0 0')
  const context=row(5,'diagnostic','FaultContext','FaultIP=fffff90000010980\nImage=TestSound.sys+0x980\nExceptionRecord=match\nContextIP=match\nMnemonic=mov\nOperandClass=system_register')
  const linked={...trace,content:trace.content.replace('nt!ExFreePool+0x20','nt!KiGeneralProtectionFault (TrapFrame @ ffffe30000000080)')
    .replace('portcls!PcNewMiniport+0x30','nt!PnpCallDriverEntry+0x20')
    .replace('00052000','00101990')+'\nffffe300000000e0 fffff90000110100 : 0 : nt!IopLoadDriver+0x31'}
  const diagnosis=run(fault,images,symbols,context,linked)
  assert.equal(diagnosis.brief?.phase,'driver_entry')
  assert.equal(diagnosis.brief?.confidence,'high')
  assert.match(issueSummary(diagnosis),/控制或调试寄存器/)
  assert.match(issueSummary(diagnosis),/1 条同名映像/)
  assert.deepEqual(jointPlan(diagnosis)?.flags,{stop:'0x7e',location:'mapped',phase:'driver_entry',unloaded_name_match:true,exception:'0xc0000096'})
  const plain=run(fault,images,symbols,change(context,'system_register','unknown'),linked)
  assert.doesNotMatch(issueSummary(plain),/控制或调试寄存器/)
  for(const decoy of [change(linked,'nt!IopLoadDriver','nt!Other'),change(linked,'nt!PnpCallDriverEntry','other!PnpCallDriverEntry'),
    change(linked,'nt!PnpCallDriverEntry','nt!Other\nffffe300000000d0 fffff90000111111 : 0 : nt!PnpCallDriverEntry')]){
    assert.equal(run(fault,images,symbols,context,decoy).brief?.phase,undefined)
  }
})

test('未登记的专用停止码不外发，只有单一已知子系统线索时才可做匿名诊断',()=>{
  const other=change(pool,'000000C2','FAB35785')
  assert.equal(jointPlan(run(other)),undefined)
  const report=run(other,images,symbols,change(trace,'nt!ExFreePool','nt!Other'))
  assert.deepEqual(jointPlan(report)?.flags,{stop:'other',location:'none',stack_family:'audio'})
  assert.equal(jointPlan(run(other,images,symbols,trace)),undefined)
})
