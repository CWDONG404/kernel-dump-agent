import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Investigator, limits } from '../src/main/v2/agent'
import { ModelGateway } from '../src/main/v2/models'
import { current, type Replay, type Strategy } from '../src/shared/v2/case'
import { allowance, fresh, practice, simulatedGateway } from './v2-harness'

/** 离线回归默认。显式的本机模型选项只允许发送固定合成材料，永不读入用户密钥和转储。 */
const args=process.argv.slice(2)
const at=(key:string)=>args.indexOf(key)>=0?args[args.indexOf(key)+1]:undefined
const endpoint=at('--local-model')
const model=at('--model')
if(args.length&&(!endpoint||!model||!args.includes('--allow-synthetic')||!/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(endpoint))){
  throw new Error('本机模型需显式传入 --local-model http://127.0.0.1:端口/v1 --model 模型名 --allow-synthetic。默认不联网。')
}
async function service(){
  if(!endpoint||!model)return simulatedGateway()
  const directory=await mkdtemp(join(tmpdir(),'kda-eval-'))
  const local=new ModelGateway({directory})
  const close=()=>rm(directory,{recursive:true,force:true})
  try {
    await local.saveSettings({provider:'ollama',baseUrl:endpoint,model,protocol:'chat',timeoutMs:30000})
    await local.testConnection()
    return {model:local,close}
  }catch(error){await close();throw error}
}
const cases:[Replay,string][]=[['counterexample','separate'],['similar','joint'],['partial','unknown']]
const rows:Array<{
  scenario:Replay;strategy:Strategy;start:string[];end:string[];expected:string
  pass:boolean;acquired:boolean;allRefs:boolean;correct:boolean;budget:boolean
  actions:number;calls:number;ms:number;requestBytes?:number;inputTokens:number|null;outputTokens:number|null
  stop:string;trace:string[];menu:unknown[]
}>=[]
const gateway=await service()
try {
  for(const [index,[scenario,expected]] of cases.entries()){
    const strategies:Strategy[]=index%2?['D3','B+']:['B+','D3']
    for(const strategy of strategies){
      const {file,collector}=await practice(scenario)
      const start=current(file)!.pairs.map(p=>p.kind)
      const menu:unknown[]=[]
      const agent=new Investigator(collector,{model:gateway.model,consent:async()=>true,observe:step=>menu.push(step)})
      const turn=await agent.ask({goal:'请找出反驳三台设备在同一过滤层发送前受阻的证据',scope:'all',
        method:'model',strategy,grant:{...allowance,fields:{...allowance.fields,question:true}}},fresh())
      const end=current(file)!.pairs
      const need=file.samples.slice(1).map(s=>s.waits?.ref)
      const acquired=need.every(r=>r&&turn.steps.some(step=>step.source==='replay'&&step.refs.includes(r))&&end[2]?.refs.includes(r)&&turn.refs.includes(r))
      const allRefs=turn.refs.every(id=>file.evidence.some(e=>e.id===id))&&turn.steps.every(st=>st.source!=='denied')
      const correct=JSON.stringify(end.map(p=>p.kind))===JSON.stringify(['unknown','unknown',expected])
      const receipts=file.sends.map(r=>r.receipt?.usage)
      const usage=(key:'inputTokens'|'outputTokens')=>receipts.length&&receipts.every(u=>u?.[key]!=null)?receipts.reduce((n,u)=>n+u![key]!,0):null
      const input=usage('inputTokens'),output=usage('outputTokens')
      const budget=turn.calls<=limits.calls&&turn.actions<=limits.actions&&turn.elapsedMs<=limits.elapsedMs&&(turn.bytes??0)<=limits.bytes&&
        (input===null||input<=limits.inputTokens)&&(output===null||output<=limits.outputTokens)
      const row={scenario,strategy,start,end:end.map(p=>p.kind),expected,acquired,allRefs,correct,budget,
        pass:correct&&acquired&&allRefs&&budget,calls:turn.calls,actions:turn.actions,ms:turn.elapsedMs,
        requestBytes:turn.bytes,inputTokens:input,outputTokens:output,stop:turn.stop,
        trace:turn.steps.filter(s=>s.action).map(s=>s.sample+'.'+s.action!.op),menu}
      rows.push(row)
      if(!row.pass)process.exitCode=1
    }
  }
  const samePaths=cases.filter(([s])=>new Set(rows.filter(r=>s===r.scenario).map(r=>JSON.stringify(r.trace))).size===1).length
  const result={mode:endpoint?'local model · synthetic':'simulated service · synthetic',model:model??'test-double',
    scope:'仅验证 H7 三条路径和受限工具调用。输出尚需人工复核，不能代表真实根因命中率。',limits,
    samePaths,passed:rows.filter(row=>row.pass).length,total:rows.length,rows}
  await mkdir('.tmp',{recursive:true})
  await writeFile('.tmp/v2-evaluation'+(endpoint?'-local':'')+'.json',JSON.stringify(result,null,2))
  console.table(rows.map(({strategy,scenario,pass,actions,calls,ms,trace})=>({strategy,scenario,pass,actions,calls,ms,path:trace.join(' → ')})))
  console.log(result.mode,' · 同路径 '+samePaths+' / '+cases.length+' · '+result.scope)
}finally{await gateway.close()}
