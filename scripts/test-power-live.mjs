// 仅手动运行。始终在临时目录创建一份虚构 0x9F 文件，不接受用户文件路径。
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { windowsFixture } from './fixture-dump.mjs'
import { AppSettingsSchema } from '../src/shared/contracts.ts'
import { AnalysisOrchestrator } from '../src/main/orchestrator.ts'
import { SessionStore } from '../src/main/session-store.ts'
import { NativeRunner } from '../src/main/native-runner.ts'
import { KimiClient } from '../src/main/kimi-client.ts'
import { renderReportHtml } from '../src/main/html-report.ts'
import { paidConsent } from './v2-paid-consent.ts'

const { key } = paidConsent('power', process.argv.slice(2))
console.error('已授权向 Kimi Code 发送合成案例，可能产生费用。')
const root=await mkdtemp(join(tmpdir(),'kda-power-live-'))
const cache=resolve('.tmp/public-check/cache')
const preset={id:'kimi-code',name:'Kimi Code',baseUrl:'https://api.kimi.com/coding/v1',defaultModel:'k3.1-pro'}
const settings=AppSettingsSchema.parse({selectedProviderId:preset.id,symbolServerEnabled:false})
const providers={getSettings:async()=>settings,getKey:async()=>key,getPreset:()=>preset,getModel:()=>preset.defaultModel}
const store=new SessionStore(join(root,'sessions'))
const client=new KimiClient()
const engine=new NativeRunner(resolve('resources/native/dump-engine.exe'))
const events=[]
let sent=0
const service=new AnalysisOrchestrator(store,providers,cache,e=>events.push(e),engine,{
  analyze:async()=>assert.fail('不允许发送调试文本'),
  completeJson:async options=>{
    const body=JSON.parse(options.body)
    assert.equal(body.messages.length,2)
    assert.ok(!/ExampleIO|0x3420|ffff|\.sys|\.dmp|ADDR_|\b[A-Z]:\\|ev-0|\.pdb/i.test(options.body))
    assert.ok(!options.body.includes(key))
    const question=JSON.parse(body.messages[1].content)
    assert.ok(++sent<=2)
    const facts=[{stop:'0x9f',location:'power',power_type:3}]
    if(sent===2)facts.push({power_operation:'set'})
    assert.deepEqual(question,{round:sent,facts,available:sent===1?['check_power']:[]})
    console.log('已核对合成特征',question)
    return client.completeJson(options)
  }
})
try {
  await service.initialize()
  const sample=join(root,'sleep-test.dmp')
  await writeFile(sample,windowsFixture('power'))
  const {id}=await service.start(sample,await service.authorizeJoint(preset.id))
  const start=Date.now()
  while(service.busy && Date.now()-start<110000)await delay(50)
  assert.ok(!service.busy)
  const session=await store.get(id)
  assert.equal(session.report?.symbolHealth.status,'healthy','请先运行 npm run test:symbols -- --online 准备公开符号')
  assert.equal(session.report.brief.subject,'ExampleIO.sys')
  if(session.state!=='completed_ai')throw Error(events.filter(e=>e.type==='warning').at(-1)?.message??'联合诊断未完成')
  assert.equal(session.report.joint.rounds.length,sent)
  const html=renderReportHtml(session.report)
  assert.ok(!html.includes(key) && !/sleep-test\.dmp|ffff840|fffff802/i.test(html))
  assert.ok(html.includes('ExampleIO.sys') && html.includes('AI 联合诊断'))
  console.log(JSON.stringify({source:session.report.source,subject:session.report.brief.subject,
    seconds:(Date.now()-start)/1000,requests:sent,model:session.report.apiUsage.model,
    insight:session.report.joint.insight,next:session.report.joint.next}))
} finally {
  service.stop()
  await rm(root,{recursive:true,force:true,maxRetries:4})
}
