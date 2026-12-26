import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  current, unique, type Grant, type GrantInput, type PermissionPreview, type Scope, type SendRecord, type Step,
  type Strategy, type Target, type Turn
} from '../../shared/v2/case'
import { type Collector, errorText } from './collector'
import { ModelGatewayError, type ModelGateway } from './models'
import { decodePlan, preparePlan } from './planning'
import { goals, hypotheses, inScope, intent, interpret, nextLocal, type Option } from './reasoning'
import { revise } from './judgment'

export const limits=Object.freeze({actions:8,calls:3,elapsedMs:90_000,bytes:72_000,outputTokens:3000,inputTokens:24000})
export interface InvestigationInput {
  scope:Scope
  goal:string
  method:'model'|'local'
  strategy:Strategy
  grant?:GrantInput
}
export const investigationInput=z.strictObject({
  scope:z.enum(['all','A','B','C']),goal:z.string().trim().min(1).max(2400),
  method:z.enum(['model','local']),strategy:z.enum(['D3','B+']),
  grant:z.strictObject({
    fields:z.strictObject({question:z.boolean(),names:z.boolean(),versions:z.boolean()}),
    requests:z.int().min(1).max(30),bytes:z.int().min(4096).max(2_000_000),pause:z.boolean()
  }).optional()
})
export type Consent=(preview:PermissionPreview,signal:AbortSignal)=>Promise<boolean>
export interface AgentHooks {
  model?:Pick<ModelGateway,'prepare'|'send'|'getSettings'>
  consent?:Consent
  update?:(turn:Turn,stage:string)=>void
  // 仅用于对照实验的观察器，不参与动作生成。
  observe?:(row:{request:number;menu:string[][];choices:string[];refs:string[]})=>void
}
const when=()=>new Date().toISOString()

export class Investigator {
  constructor(private readonly collector:Collector,private readonly hooks:AgentHooks={}) {}
  async ask(input:InvestigationInput,signal:AbortSignal) {
    const ask=investigationInput.parse(input)
    const {file,journal}=this.collector
    const selected=inScope(file,ask.scope).map(s=>s.id)
    if(!selected.length||!current(file))throw new Error('请等待初查完成，再选择样本开始提问')
    const t=Date.now()
    const v=current(file)!.version
    const turn:Turn={id:randomUUID(),at:when(),goal:ask.goal,scope:ask.scope,method:ask.method,
      strategy:ask.strategy,startVersion:v,endVersion:v,hypotheses:hypotheses(file,ask.scope),steps:[],
      answer:'',refs:[],stop:'',calls:0,actions:0,elapsedMs:0,bytes:0,plan:[]}
    const controls=new AbortController()
    const active=AbortSignal.any([signal,controls.signal])
    const timeout=setTimeout(()=>controls.abort(),limits.elapsedMs)
    let remainingInput=limits.inputTokens as number
    let remainingOutput=limits.outputTokens as number
    const note=(label:string)=>{
      turn.elapsedMs=Date.now()-t
      turn.endVersion=current(file)!.version
      this.hooks.update?.(turn,label)
    }
    const step=(row:Step)=>{
      turn.steps.push(row)
      note(row.title)
    }
    const take=async (choice:Option)=>{
      active.throwIfAborted()
      if(turn.actions>=limits.actions)throw new Error('已达到单次问题的工具上限')
      turn.actions++
      note(choice.purpose)
      const result=await this.collector.run(choice.action,choice.purpose,active)
      if(result.source!=='existing') {
        turn.modelNote=undefined
        turn.modelRefs=undefined
        revise(file,result.sample+' · '+result.title)
        turn.hypotheses=hypotheses(file,ask.scope)
        journal.save()
      }
      step(result)
      return result
    }
    const local=async()=>{
      let stalled=0
      while(turn.actions<limits.actions){
        active.throwIfAborted()
        const candidate=nextLocal(file,turn)
        if(!candidate)break
        const result=await take(candidate)
        const readable=result.refs.some(id=>file.evidence.find(e=>e.id===id)?.coverage==='complete')
        stalled=result.source==='existing'||!readable?stalled+1:0
        if(stalled>=3&&!nextLocal(file,turn)?.action.threadId){turn.stop='连续检查未获取完整记录，改由用户补充材料';break}
      }
      if(!turn.stop)turn.stop=turn.actions>=limits.actions?'本轮 8 项工具额度已用完':
        turn.actions?'当前问题的可用检查已完成，未重复已知查询':'没有需要执行的新检查，仅依据案件记录说明'
    }

    const modeled=async()=>{
      const gateway=this.hooks.model
      if(!gateway)throw new Error('模型服务未配置')
      const settings=await gateway.getSettings()
      if(!settings.capabilities)throw new Error('模型尚未通过本次会话的连接测试')
      turn.modelName=settings.model
      let grant=ask.grant?undefined:file.grant
      if(!grant&&!ask.grant)throw new Error('案件没有有效的模型授权')
      const fields=grant?.fields??ask.grant!.fields
      let mustApprove=!grant
      let staleRounds=0
      while(turn.calls<limits.calls&&turn.actions<limits.actions){
        active.throwIfAborted()
        note('根据本轮证据准备模型请求')
        const remaining=limits.actions-turn.actions
        const plan=preparePlan(file,turn,fields,settings.capabilities.tools,remaining)
        if(!plan.refs.size)throw new Error('没有可引用的已授权事实')
        const prepared=await gateway.prepare(plan.request)
        const {body,...p}=prepared.preview
        const requests=grant?.remaining??ask.grant?.requests??0,bytes=grant?.byteBalance??ask.grant?.bytes??0
        if(requests<1||bytes<p.bytes||(turn.bytes??0)+p.bytes>limits.bytes||remainingInput<=0||remainingOutput<1000){
          turn.stop='已达到模型请求、用量或正文预算，未发送下一次请求'
          return
        }
        if(grant&&!validGrant(grant,selected,p)){
          delete file.grant
          turn.stop='案件授权已过期、目标或配置已变化，需重新核对'
          return
        }
        // 案件授权可以复用已选结构化字段。新问题中的自由文本每轮都须先展示，避免自动外发后续补充。
        const newQuestion=fields.question&&turn.calls===0
        if(mustApprove||grant?.pause||newQuestion){
          const extra=[fields.names?'含模块名':'模块字段匿名',fields.versions?'含系统与模块版本':'隐藏版本字段',
            fields.question?'发送本轮问题原文，文字中的名称、版本和敏感信息不会自动移除':'仅问题类型'].join(' · ')
          const frequency=(grant?.pause??ask.grant?.pause)?'逐次确认':
            fields.question?'本轮范围内可自动追加，下个问题原文需重新确认':'授权范围内后续自动发送'
          const ok=await this.hooks.consent?.({
            id:p.requestId,kind:'model',title:mustApprove?'核准本案模型访问':newQuestion?'核准本轮问题原文':'核准本次模型请求',destination:p.endpoint,
            detail:[p.model,p.protocol,selected.join(' / '),extra].join(' · '),
            budget:'当前 '+p.bytes+' B · 余额 '+requests+' 次 / '+bytes+' B · 每次最多 1000 输出 token'+
            ' · '+frequency+(mustApprove?' · 仅本案 8 小时':''),
            payload:body
          },active)
          active.throwIfAborted()
          if(!ok){turn.stop='用户拒绝发送，已保留本地证据';return}
          if(!grant){
            grant={provider:p.provider,model:p.model,configId:p.configId,endpoint:p.endpoint,scope:selected,fields,created:when(),
              expires:new Date(Date.now()+8*3600000).toISOString(),pause:ask.grant!.pause,remaining:requests,byteBalance:bytes}
            file.grant=grant
            mustApprove=false
          }
        }
        if(!grant||grant!==file.grant||!validGrant(grant,selected,p))throw new Error('模型授权已撤回或失效')
        active.throwIfAborted()
        grant.remaining--
        grant.byteBalance-=p.bytes
        turn.calls++
        turn.bytes=(turn.bytes??0)+p.bytes
        const entry=journal.add('all',{op:'request',source:'model',coverage:'complete',title:'模型请求 · 第 '+turn.calls+' 轮',
          detail:p.model+' · '+p.bytes+' B · '+p.protocol+' / '+p.mode},body)
        const sent:SendRecord={ref:entry.id,request:p,status:'sending',sentAt:when()}
        file.sends.push(sent)
        // 先持久化预扣和授权正文，中途退出后不能借恢复会话重发。
        journal.save()
        note('模型调查 · 第 '+turn.calls+' / '+limits.calls+' 轮')
        let reply
        try {
          reply=await gateway.send(prepared,active)
          sent.status='completed'
          sent.receipt=reply.receipt
        }catch(error) {
          sent.status=active.aborted?'cancelled':'failed'
          if(error instanceof ModelGatewayError)sent.receipt=error.receipt
          throw error
        }finally{journal.save()}
        active.throwIfAborted()
        remainingInput-=reply.usage.inputTokens??0
        remainingOutput-=Math.max(1000,reply.usage.outputTokens??0)
        const {items,output}=decodePlan(reply,plan,turn,remaining)
        this.hooks.observe?.({request:turn.calls,menu:plan.menu.map(m=>m.items.map(i=>i.action.sample+'.'+i.action.op)),choices:output.select,refs:output.refs})
        turn.plan!.push(output.hypothesis)
        turn.modelNote=output.interpretation
        turn.modelRefs=unique(output.refs)
        step({sample:turn.scope,title:'模型提出待核实的解释',purpose:output.hypothesis,outcome:output.test,source:'model',refs:output.refs,ms:reply.receipt.durationMs})
        if(!items.length){turn.stop='模型停止补查，当前解释保留为待复核意见';return}
        let added=0
        for(const item of items){
          const result=await take(item)
          if(result.source!=='existing'&&result.refs.some(r=>file.evidence.find(e=>e.id===r)?.coverage!=='failed'))added++
        }
        staleRounds=added?0:staleRounds+1
        if(staleRounds>=2){turn.stop='连续两轮没有取得新记录，已停止';return}
      }
      turn.stop=turn.actions>=limits.actions?'工具预算已用完，已按末次取证更新本地判断':'三轮模型请求已用完，已按末次取证更新本地判断'
    }

    try {
      note(goals[intent(ask.goal)])
      if(ask.method==='local')await local()
      else await modeled()
    }catch(error){
      turn.stop=signal.aborted?'用户取消调查，已保留已完成的步骤':controls.signal.aborted?'本轮调查达到 90 秒上限':
        (ask.method==='model'?'模型调查已停用，本轮保留本地判断。':'调查中止。')+errorText(error)
      step({sample:turn.scope,title:'停止追加',purpose:'保护调查边界',outcome:turn.stop,source:'denied',refs:[],ms:0})
    }finally {
      clearTimeout(timeout)
    }
    const result=interpret(file,turn)
    turn.answer=result.answer
    turn.refs=unique([...result.refs,...(turn.modelRefs??[])])
    turn.endVersion=current(file)!.version
    turn.elapsedMs=Date.now()-t
    file.turns.push(turn)
    journal.save()
    return turn
  }
}
function validGrant(g:Grant,targets:Target[],p:Pick<Grant,'provider'|'configId'|'model'|'endpoint'>) {
  return g.provider===p.provider&&g.configId===p.configId&&g.model===p.model&&g.endpoint===p.endpoint
    &&Date.parse(g.expires)>Date.now()&&targets.every(id=>g.scope.includes(id))
}
