import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ModelGateway } from '../src/main/v2/models'
import { Collector } from '../src/main/v2/collector'
import { Journal } from '../src/main/v2/journal'
import { createExercise } from '../src/main/v2/replay'
import { type Plan } from '../src/main/v2/planning'
import type { GrantInput, Replay } from '../src/shared/v2/case'

/** 离线验收专用的服务替身。不能进入产品构建。无权查看分支名、判分器或本地案件。 */
export interface SyntheticInput {
  samples:{sample:string;ref:string;queue?:{ref:string;state:string}}[]
  choices:{id:string;actions:{sample:string;op:string}[]}[]
  limits:{choose:number;actions:number}
}
export type Simulate=(packet:SyntheticInput)=>Plan|Response
export function exercisePolicy(packet:SyntheticInput):Plan {
  const next=packet.choices.find(k=>k.actions.length===1&&k.actions[0]?.op==='wait')
  const examined=packet.samples.filter(s=>s.queue&&s.queue.state!=='unknown')
  const refs=examined.length?examined.map(s=>s.queue!.ref):packet.samples.map(s=>s.ref)
  return {hypothesis:'观察到的等待可能发生在交接前或交接后。',test:'核对本机请求绑定的交接观察。',
    select:next?[next.id]:[],refs,interpretation:'合成模拟器只检查动作和引用。缺失交接时不能确认根因。'}
}
export const allowance:GrantInput={requests:3,bytes:72000,fields:{question:false,names:false,versions:false},pause:false}
export const fresh=()=>new AbortController().signal

export async function simulatedGateway(policy:Simulate=exercisePolicy,tools=true) {
  const directory=await mkdtemp(join(tmpdir(),'kda-model-synthetic-'))
  const bodies:string[]=[]
  const fetch:typeof globalThis.fetch=async(_url,init)=>{
    function reply(value:unknown,tool?:string) {
      return new Response(JSON.stringify({choices:[{
        finish_reason:tool?'tool_calls':'stop',
        message:tool?{role:'assistant',tool_calls:[{type:'function',function:{name:tool,arguments:JSON.stringify(value)}}]}:
          {role:'assistant',content:JSON.stringify(value)}
      }]}),{headers:{'Content-Type':'application/json'}})
    }
    const body=String(init?.body)
    const data=JSON.parse(body)
    const fn=data.tools?.[0]?.function
    if(fn?.name==='confirm_connection')return tools?reply({check:fn.parameters.properties.check.enum[0]},fn.name):reply('no-tools')
    const schema=data.response_format?.json_schema?.schema
    if(schema?.properties?.check)return reply({check:schema.properties.check.enum[0]})
    if(body.includes('Synthetic connection check'))return reply('OK')
    bodies.push(body)
    const payload=policy(JSON.parse(data.messages[1].content))
    return payload instanceof Response?payload:reply(payload,fn?.name)
  }
  const model=new ModelGateway({directory,fetch})
  const close=()=>rm(directory,{recursive:true,force:true})
  try {
    await model.saveSettings({provider:'compatible',model:'exercise-engine',baseUrl:'https://example.invalid/v1',timeoutMs:3000,protocol:'chat'})
    await model.testConnection()
    return {model,bodies,close}
  }catch(e){await close();throw e}
}

export async function practice(branch:Replay='counterexample') {
  const file=createExercise(branch)
  const journal=new Journal(file)
  const collector=new Collector(journal)
  await collector.initial(file.samples,fresh())
  return {file,collector,journal}
}
