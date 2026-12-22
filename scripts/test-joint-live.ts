// 仅用于手动联调。没有文件读取或文件参数，不引入用户的任何已经保存的报告。
import assert from 'node:assert/strict'
import { AppSettingsSchema, type Evidence } from '../src/shared/contracts'
import { KimiClient } from '../src/main/kimi-client'
import { buildLocalReport } from '../src/main/report'
import { JointStopped, runJoint } from '../src/main/joint-diagnosis'

const key=process.env.KIMI_API_KEY?.trim()
const mode=process.argv[2]
if(!key?.startsWith('sk-kimi-')|| !['service','watchdog'].includes(mode??'') || process.argv.length!==3) {
  throw new Error('需要 Kimi Code 环境变量和 service 或 watchdog 合成场景')
}
const settings=AppSettingsSchema.parse({selectedProviderId:'kimi-code'})
const preset={id:'kimi-code',name:'Kimi Code',baseUrl:'https://api.kimi.com/coding/v1',defaultModel:'k3.1-pro'} as const
const items: Evidence[]=[]
function add(category:Evidence['category'],command:string,content:string) {
  items.push({category,title:'合成联调',id:'ev-00'+(items.length+1),command,content,
    redactedContent:'',createdAt:'',shareByDefault:false})
}
if(mode==='service'){
  add('bugcheck','ReadBugCheckData','Bugcheck code 0000003B\nArguments C0000005 FFFFF80100000123 FFFFA10000000220 0')
  add('modules','lm t n','fffff80100000000 fffff80100010000 MockSensor MockSensor.sys')
  add('diagnostic','FaultContext','FaultIP=fffff80100000123\nImage=MockSensor.sys+0x123\nContextIP=match')
}else add('bugcheck','ReadBugCheckData','Bugcheck code 00000133\nArguments 1 0x1e00 0 0')
const local=buildLocalReport('fixture',{path:'',fileName:'demo.dmp',size:0,fingerprint:'',lastModified:'',architecture:'x64',dumpClass:'kernel'},items)
const client=new KimiClient()
const signal=AbortSignal.timeout(90000)
try{
  const started=performance.now()
  const {joint,apiUsage}=await runJoint({report:local,settings,model:preset.defaultModel,signal,
    onStep:async (round,step)=>console.log('观察',round,step.question),
    ask:async body=>{
      assert.ok(!body.includes(key))
      assert.doesNotMatch(body,/MockSensor|0x123\b|fffff80|\.dmp|ADDR_|[a-z]:\\|ev-00|合成联调/i)
      console.log('发送的特征',JSON.parse(body).messages[1].content)
      return client.completeJson({body,signal,preset,key})
    }})
  if (mode==='watchdog') assert.equal(joint.rounds.length,1)
  console.log(JSON.stringify({mode,model:apiUsage.model,rounds:joint.rounds.length,tokens:apiUsage.totalTokens,
    seconds:Math.round((performance.now()-started)/1000),insight:joint.insight,next:joint.next}))
}catch(e){
  console.error(e instanceof JointStopped?e.message:e instanceof Error?e.message.match(/HTTP \d{3}/)?.[0]??e.name:'联调失败')
  process.exitCode=1
}
