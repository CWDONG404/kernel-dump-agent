import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildLocalReport, redactReportForExport } from '../src/main/report'
import { renderReportHtml } from '../src/main/html-report'
import { fromSavedReport } from '../src/main/saved-report'
import { withBrief } from '../src/main/session-view'
import { jointPlan } from '../src/main/joint-diagnosis'
import { issueSummary } from '../src/shared/brief'
import type { Evidence } from '../src/shared/contracts'
import { evidence, fixedDump } from './fixtures'

function row(n:number,category:Evidence['category'],command:string,content:string) {
  return evidence({id:'ev-'+String(n).padStart(3,'0'),category,command,content,redactedContent:''})
}
const stop=row(1,'bugcheck','ReadBugCheckData',
  'Bugcheck code 0000007E\nArguments FFFFFFFFC0000096 FFFFF80012345670 FFFFE60000000400 FFFFE60000000500')
const module=row(2,'modules','lm t n','fffff800`12340000 fffff800`12380000 SampleIO SampleIO.sys')
const context=row(3,'diagnostic','FaultContext',
  'FaultIP=fffff80012345670\nImage=SampleIO.sys+0x5670\nExceptionRecord=match\nContextIP=match')
const symbols=row(4,'symbols','KernelSymbols','Kernel symbols loaded')
const check=(items:Evidence[])=>buildLocalReport('test',fixedDump,items)
const change=(r:Evidence,from:string,to:string)=>({...r,content:r.content.replace(from,to)})

test('地址、模块区间、两个独立的现场记录和最终内核符号结果分别参与定位',()=>{
  const report = check([stop,module,context])
  assert.match(report.brief!.cause,/特权指令异常（0xC0000096）/)
  assert.equal(report.brief!.subject,'SampleIO.sys')
  assert.equal(report.brief!.offset,'0x5670')
  assert.equal(report.brief!.confidence,'medium')
  assert.match(report.rootCause.explanation,/异常记录和保存的指令指针都/)
  const matched = check([stop,module,context,row(5,'symbols','.reload /f nt','error not found'),symbols])
  assert.equal(matched.symbolHealth.status,'healthy')
  assert.equal(matched.brief!.confidence,'high')
  const unavailable=check([stop,module,context,symbols,row(6,'symbols','KernelSymbols','Kernel symbols unavailable')])
  assert.equal(unavailable.symbolHealth.status,'unavailable')
  assert.equal(unavailable.brief!.confidence,'medium')
  const mismatch=change(context,'ContextIP=match','ContextIP=mismatch')
  for(const record of [mismatch, change(context,'ExceptionRecord=match','ExceptionRecord=mismatch'),
    change(context,'12345670','12346670'),change(context,'SampleIO','Other'),change(context,'0x5670','0x5671'),
    change(context,'Image=SampleIO.sys+0x5670','Mapping=ambiguous')]){
    const r=check([stop,module,record,symbols])
    assert.equal(r.brief?.basis,'conflict')
    assert.equal(r.brief?.subject,'暂时无法定位')
    assert.equal(r.rootCause.title,r.brief?.subject)
  }
})

test('异常现场存在时才提供访存类型、指令和文件版本',()=>{
  const status=change(stop,'C0000096','C0000005')
  const record={...context,content:context.content+'\nAccess=read\nMnemonic=mov\nFileVersion=1.4.7.22'}
  const report=check([status,module,record])
  const summary=issueSummary(report)
  assert.match(summary,/读取内存/)
  assert.match(summary,/指令 MOV/)
  assert.match(summary,/文件版本 v1\.4\.7\.22/)
  assert.match(issueSummary(redactReportForExport(report)),/文件版本 v1\.4\.7\.22/)
  assert.doesNotMatch(issueSummary(check([status,module])),/读取内存|指令 MOV|文件版本/)
  assert.doesNotMatch(issueSummary(check([status,module,change(record,'ContextIP=match','ContextIP=mismatch')])),/指令 MOV/)
})

test('系统组件、加载区间以外的地址或无关栈帧不能作为责任驱动',()=>{
  const core=change(module,'SampleIO SampleIO.sys','nt ntoskrnl.exe')
  const r=check([stop,core,change(context,'SampleIO.sys','ntkrnlmp.exe')])
  assert.equal(r.brief?.basis,'system')
  assert.equal(r.brief?.subject,'暂时无法定位')
  const ordinary=row(5,'stack','kv','ffffe60000001000 fffff80012345670 : 0 : Innocent!Call+0x3')
  assert.equal(check([stop,ordinary]).brief?.basis,'none')
  assert.equal(check([stop,change(module,'12380000','12345670'),ordinary]).brief?.basis,'none')
})

const alias=row(4,'bugcheck','ReadBugCheckData','Bugcheck code 0000007E\nArguments 0xC0000096 [ADDR_014] [ADDR_032] [ADDR_050]')
const loaded=row(6,'modules','lm t n',
  '[ADDR_042] [ADDR_043] MockFilter MockFilter.sys 17BDAB26 (This is a reproducible build file hash, not a timestamp)\n'+
  'Unloaded modules:\n[ADDR_044] [ADDR_045] MockFilter MockFilter.sys')
const stack=row(7,'stack','kv',[
  '[ADDR_102] [ADDR_014] : 0 0 : nt!Dispatch+0x32 (TrapFrame @ [ADDR_771])',
  'Unable to load image MockFilter.sys, Win32 error 0n2',
  '[ADDR_103] [ADDR_211] : 0 0 : MockFilter+0xaf51',
  '[ADDR_104] [ADDR_213] : 0 0 : MockFilter+0x5355',
  '[ADDR_105] [ADDR_214] : 0 0 : MockFilter+0x103',
  '[ADDR_106] [ADDR_215] : 0 0 : MockFilter+0x4334',
  '[ADDR_107] [ADDR_216] : 0 0 : Other!Inner+0x44'
].join('\n'))
const failed=row(8,'diagnostic','!analyze -v','No export analyze found\nProbably caused by : Misleading.sys')

test('旧报告的匿名代号只能判等，陷阱帧、后继偏移栈和已加载映像共同支持中等线索',()=>{
  const r=check([alias,loaded,stack,failed])
  const b=r.brief!
  assert.equal(b.basis,'trap')
  assert.equal(b.confidence,'medium')
  assert.equal(b.subject,'MockFilter.sys')
  assert.equal(b.offset,'0xaf51')
  assert.match(issueSummary(r),/栈上偏移/)
  assert.match(issueSummary(r),/连续 4 帧/)
  assert.match(issueSummary(r),/构建标识 17BDAB26/)
  assert.doesNotMatch(issueSummary(r),/Misleading|ADDR_|[a-z]:\\|模块内偏移/i)
  assert.deepEqual(r.rootCause.evidenceIds.sort(),['ev-004','ev-006','ev-007'])
  const numericStack=change(stack,'[ADDR_014]','FFFFF80012345670')
  const elsewhere=row(6,'modules','lm t n','fffff80111110000 fffff80111180000 MockFilter MockFilter.sys')
  assert.equal(check([stop,elsewhere,numericStack]).brief?.basis,'none')
  const old={...r,brief:undefined}
  assert.equal(withBrief(old).brief?.subject,b.subject)
  assert.equal(old.brief,undefined)
  for(const [m,s] of [
    [loaded,change(stack,'[ADDR_014]','[ADDR_114]')], [loaded,change(stack,'TrapFrame','Frame')],
    [loaded,change(stack,'MockFilter+0x5355','Other+0x5355')], [loaded,{...stack,content:'Following frames may be wrong\n'+stack.content}],
    [loaded,{...stack,content:stack.content+'\n'+stack.content}],
    [{...loaded,content:'Unloaded modules:\n'+loaded.content},stack],
    [{...loaded,content:loaded.content+'\n[output truncated]'},stack]
  ] as const) {
    assert.equal(check([alias,m,s]).brief?.subject,'暂时无法定位')
  }
})

test('HTML 仅重读固定证据，忽略旧标题、候选、AI 和外部内容，拒绝异常结构',()=>{
  const r=check([alias,loaded,stack,failed])
  const html=renderReportHtml(r).replace('蓝屏诊断</b>','内核转储复核</b>')
    .replace('<h1>'+r.brief!.cause.replace(/。$/,'')+'</h1>','<h1>旧判断误称 Unrelated.sys</h1>')
  const opened=fromSavedReport('offline',html,fixedDump)
  assert.equal(opened.fromHtml,true)
  assert.equal(opened.brief?.basis,'trap')
  assert.equal(opened.brief?.subject,'MockFilter.sys')
  assert.equal(jointPlan(opened),undefined)
  assert.ok(opened.evidence.every(e=>!e.shareByDefault))
  assert.doesNotMatch(JSON.stringify(opened),/Unrelated/)
  assert.match(renderReportHtml(opened),/HTML 证据重读/)
  for (const bad of ['<html></html>',html+'<script></script>',html+'<img src="file:///x">',
    html.replace('04 &nbsp;','06 &nbsp;'),html.replace('id="ev-1"','id="ev-0"'),html.replace('ReadBugCheckData','new-command')]){
    assert.throws(()=>fromSavedReport('bad',bad,fixedDump),/未识别/)
  }
})

test('新版导出保留可交接的偏移和异常状态，地址不外泄，重读不会夸大定位可信度',()=>{
  const original=check([stop,module,context,symbols])
  const html=renderReportHtml(original)
  assert.doesNotMatch(html,/fffff800|ffffe600|MEMORY\.DMP/i)
  assert.match(html,/0xC0000096/)
  const reopened=fromSavedReport('reopen',html,fixedDump)
  assert.equal(reopened.brief!.basis,'mapped')
  assert.equal(reopened.brief!.subject,'SampleIO.sys')
  assert.equal(reopened.brief!.confidence,'medium')
  assert.equal(redactReportForExport(reopened).fromHtml,true)
})

test('只有电源请求、当前设备层、已加载映像和匹配的符号全都相符时才提名',()=>{
  const source=row(1,'bugcheck','ReadBugCheckData','Bugcheck code 9F\nArguments 3 ffff850000001500 0 ffff850000001800')
  const power=row(5,'diagnostic','PowerRequest','Request=ffff850000001800\nPowerDeviceImage=SampleIO.sys\nPowerMinor=2')
  const r=check([source,module,symbols,power])
  assert.equal(r.brief?.basis,'power')
  assert.equal(r.brief?.confidence,'medium')
  assert.match(r.rootCause.explanation,/设置电源状态/)
  assert.equal(r.brief?.subject,'SampleIO.sys')
  assert.deepEqual(jointPlan(r)?.possible[0]?.fact,{power_operation:'set'})
  const imported=fromSavedReport('legacy',renderReportHtml(r),fixedDump)
  assert.equal(imported.brief?.basis,'power')
  for (const items of [[source,module,power],[source,symbols,power],[source,module,symbols,change(power,'1800','1900')],
    [source,module,symbols,change(power,'SampleIO.sys','Unknown.sys')],
    [change(source,'Arguments 3','Arguments 4'),module,symbols,power]]){
    assert.equal(check(items).brief?.subject,'暂时无法定位')
  }
})
