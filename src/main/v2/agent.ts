import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  askScopes, askTargets, current, unique, projectionVersion, type AskScope, type Grant, type GrantInput, type PermissionPreview, type SendRecord, type Step,
  type Strategy, type Target, type Turn
} from '../../shared/v2/case'
import { type Collector, errorText } from './collector'
import { ModelGatewayError, type ModelGateway } from './models'
import { decodePlan, preparePlan } from './planning'
import { frameQuestion } from './frame-window'
import { goals, hypotheses, inScope, intent, interpret, nextLocal, type Option } from './reasoning'
import { revise } from './judgment'
import { checkModelFacts } from './model-facts'

export const limits=Object.freeze({actions:8,calls:3,elapsedMs:90_000,bytes:72_000,outputTokens:3000,inputTokens:24000})
export interface InvestigationInput {
  scope:AskScope
  goal:string
  method:'model'|'local'
  strategy:Strategy
  grant?:GrantInput
}
export const investigationInput=z.strictObject({
  scope:z.enum(askScopes),goal:z.string().trim().min(1).max(2400),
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
const grantHours=8

export class Investigator {
  constructor(private readonly collector:Collector,private readonly hooks:AgentHooks={}) {}
  async ask(input:InvestigationInput,signal:AbortSignal) {
    const ask=investigationInput.parse(input)
    const {file,journal}=this.collector
    // 提交新的授权范围即放弃旧授权。先提交撤销，避免等待预览、降级或中断期间重开仍能沿用旧范围。
    const replacing=!!ask.grant&&!!file.grant
    if(replacing || file.grant && file.grant.projection !== projectionVersion){
      delete file.grant
      try { journal.save() }
      catch { throw new Error('无法保存旧授权的撤销记录，未准备或发送模型请求。请检查案件存储并重新核对授权。') }
    }
    const inherited=file.grant
    const samples=file.samples.map(sample=>({sample,id:sample.id}))
    const caseId=file.id
    const selected=inScope(file,ask.scope).map(s=>s.id)
    const requested=askTargets(ask.scope)
    if(requested.length===2&&(selected.length!==2||requested.some(id=>!current(file)?.findings.some(f=>f.target===id))))
      throw new Error('提问范围中的样本缺失或尚未完成初查，请重新选择样本')
    if(!selected.length||!current(file))throw new Error('请等待初查完成，再选择样本开始提问')
    const t=Date.now()
    const v=current(file)!.version
    const turn:Turn={id:randomUUID(),at:when(),goal:ask.goal,scope:ask.scope,method:ask.method,
      strategy:ask.strategy,startVersion:v,endVersion:v,hypotheses:hypotheses(file,ask.scope,ask.goal),steps:[],
      answer:'',refs:[],stop:'',calls:0,actions:0,elapsedMs:0,bytes:0,plan:[]}
    const controls=new AbortController()
    const active=AbortSignal.any([signal,controls.signal])
    const timeout=setTimeout(()=>controls.abort(),limits.elapsedMs)
    let pendingReview=false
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
      if(!selected.includes(choice.action.sample))throw new Error('调查动作超出本轮样本范围')
      if(turn.actions>=limits.actions)throw new Error('已达到单次问题的工具上限')
      turn.actions++
      note(choice.purpose)
      const before=file.evidence.length
      const result=await this.collector.run(choice.action,choice.purpose,active)
      const {sample,op}=choice.action
      const epoch=file.samples.find(s=>s.id===sample)?.epoch
      // 本动作新增的本代观测才算进展。恢复会话、失败审计、空记录和旧引用都不续期。
      const added=(result.source==='new'||result.source==='replay')&&result.sample===sample&&
        file.evidence.slice(before).some(e=>result.refs.includes(e.id)&&e.target===sample&&e.op===op&&e.epoch===epoch&&
          (e.source==='dbgeng'||e.source==='replay')&&(e.coverage==='complete'||e.coverage==='partial'))
      if(result.source!=='existing') {
        if(turn.method==='model')pendingReview=true
        turn.modelNote=undefined
        turn.modelRefs=undefined
        turn.modelChecks=undefined
        revise(file,result.sample+' · '+result.title)
        turn.hypotheses=hypotheses(file,ask.scope,ask.goal,turn.startVersion)
        journal.save()
      }
      step(result)
      return added
    }
    const local=async()=>{
      let stalled=0
      while(turn.actions<limits.actions){
        active.throwIfAborted()
        const candidate=nextLocal(file,turn)
        if(!candidate)break
        stalled=await take(candidate)?0:stalled+1
        if(stalled>=3){
          // 同一批栈可能全部缺页。已确认边界的未读续页和另一条未试线程仍是不同取证目标。
          const next=nextLocal(file,turn)?.action
          if(!next?.threadId&&!(next?.op==='threads'&&next.offset)){
            turn.stop='连续检查未获取可用的新记录，改由用户补充材料';break
          }
        }
      }
      if(!turn.stop)turn.stop=turn.actions>=limits.actions?'本轮 8 项工具额度已用完':
        turn.actions?'当前问题的可用检查已完成，未重复已知查询':'没有需要执行的新检查，仅依据案件记录说明'
    }

    const modeled=async()=>{
      const gateway=this.hooks.model
      if(!gateway)throw new Error('模型服务未配置')
      let grant=inherited
      if(!grant&&!ask.grant)throw new Error('案件没有有效的模型授权')
      const fields={...(grant?.fields??ask.grant!.fields)}
      const pause=grant?.pause??ask.grant!.pause
      // 预览和网络准备均会让出执行权。每次恢复时检查是否仍对应同一批样本与同一份授权。
      const checkScope=()=>{
        active.throwIfAborted()
        if(file.grant!==grant)throw new Error('模型授权已撤回或变更')
        if(file.id!==caseId||file.samples.length!==samples.length||samples.some(({sample,id},i)=>file.samples[i]!==sample||sample.id!==id)||
          grant&&(!selected.every(id=>grant!.scope.includes(id))||!(Date.parse(grant.expires)>Date.now())||
            grant.pause!==pause||grant.fields.question!==fields.question||grant.fields.names!==fields.names||
            grant.fields.versions!==fields.versions)){
          delete file.grant
          journal.save()
          throw new Error('案件授权已过期、样本或字段范围已变化，需重新核对')
        }
      }
      checkScope()
      const settings=await gateway.getSettings()
      checkScope()
      if(!settings.capabilities)throw new Error('模型尚未通过本次会话的连接测试')
      turn.modelName=settings.model
      let mustApprove=!grant
      let staleRounds=0
      while(turn.calls<limits.calls&&turn.actions<limits.actions){
        checkScope()
        note('根据本轮证据准备模型请求')
        const remaining=limits.actions-turn.actions
        // 已拿到结果后给本机模型一次有编号约束的复核机会，避免把再次调用工具误作必选项。
        const caps=settings.capabilities
        const nativeSchema=caps.protocol==='ollama' && caps.structured
        const reviewing=nativeSchema && (turn.actions>0 || intent(turn.goal)==='explain' || frameQuestion(turn.goal)?.direct===true)
        const requests=grant?.remaining??ask.grant?.requests??0,bytes=grant?.byteBalance??ask.grant?.bytes??0
        const usable=Math.min(requests,limits.calls-turn.calls,Math.floor(remainingOutput/1000))
        if(!Number.isSafeInteger(usable)||usable<1||remainingInput<=0){
          turn.stop='本轮或案件模型请求预算已用完，未发送下一次请求'
          return
        }
        const plan=preparePlan(file,turn,fields,caps.tools && !reviewing,remaining,nativeSchema,usable)
        if(!plan.refs.size)throw new Error('没有可引用的已授权事实')
        const prepared=await gateway.prepare(plan.request)
        checkScope()
        const {body,...p}=prepared.preview
        if(settings.configId!==p.configId||settings.model!==p.model||settings.provider!==p.provider||
          grant&&!validGrant(grant,selected,p)){
          delete file.grant
          journal.save()
          turn.stop='案件授权已过期、目标或配置已变化，需重新核对'
          return
        }
        if(!Number.isSafeInteger(requests)||!Number.isSafeInteger(bytes)||bytes<p.bytes||
          (turn.bytes??0)+p.bytes>limits.bytes){
          turn.stop='已达到模型请求、用量或正文预算，未发送下一次请求'
          return
        }
        // 案件授权可以复用已选结构化字段。新问题中的自由文本每轮都须先展示，避免自动外发后续补充。
        const newQuestion=fields.question&&turn.calls===0
        if(mustApprove||pause||newQuestion){
          const extra=[fields.names?'含模块名':'模块字段匿名',fields.versions?'含系统与模块版本':'隐藏版本字段',
            fields.question?'发送本轮问题原文，文字中的名称、版本和敏感信息不会自动移除':'仅问题类型与核对主题'].join(' · ')
          const frequency=pause?'逐次确认':
            fields.question?'本轮范围内可自动追加，下个问题原文需重新确认':'授权范围内后续自动发送'
          const previous=mustApprove&&file.sends.length
            ?{requests:file.sends.length,bytes:file.sends.reduce((n,r)=>n+r.request.bytes,0)}:undefined
          const history=previous?' · 本案历史预扣 '+previous.requests+' 次 / '+previous.bytes+' B（含失败或状态未知的请求）':''
          const ok=await this.hooks.consent?.({
            id:p.requestId,kind:'model',title:mustApprove?'核准本案模型访问':newQuestion?'核准本轮问题原文':'核准本次模型请求',destination:p.endpoint,
            detail:[p.model,p.protocol,selected.join(' / '),extra].join(' · '),
            modelPolicy:{fresh:mustApprove,replacing:mustApprove&&replacing,pause,question:fields.question,
              requests,byteBalance:bytes,bytes:p.bytes,mode:p.mode,outputTokens:plan.request.maxOutputTokens,
              hours:grantHours,expires:grant?.expires,previous},
            budget:(mustApprove&&replacing?'旧授权已撤销 · ':'')+'当前 '+p.bytes+' B · '+
              (mustApprove?'本次新授权上限 ':'余额 ')+requests+' 次 / '+bytes+' B · 每次最多 1000 输出 token'+
              ' · '+frequency+(mustApprove?' · 仅本案 '+grantHours+' 小时':'')+history,
            payload:body
          },active)
          checkScope()
          if(!ok){turn.stop='用户拒绝发送，已保留本地证据';return}
          if(!grant){
            const approved=Date.now()
            grant={projection:projectionVersion,provider:p.provider,model:p.model,configId:p.configId,endpoint:p.endpoint,scope:[...selected],
              fields:{...fields},created:new Date(approved).toISOString(),expires:new Date(approved+grantHours*3600000).toISOString(),
              pause,remaining:requests,byteBalance:bytes}
            file.grant=grant
            mustApprove=false
          }
        }
        if(!grant||grant!==file.grant||!validGrant(grant,selected,p))throw new Error('模型授权已撤回或失效')
        if(grant.remaining!==requests||grant.byteBalance!==bytes)throw new Error('授权余额已变化，请重新核对预算')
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
        let reply
        try {
          try { journal.save() }
          catch {
            delete file.grant
            throw new Error('无法保存请求预扣记录，已停止本次发送并撤销授权')
          }
          note('模型调查 · 第 '+turn.calls+' / '+limits.calls+' 轮')
          checkScope()
          reply=await gateway.send(prepared,active)
          sent.status='completed'
          sent.receipt=reply.receipt
        }catch(error) {
          sent.status=active.aborted?'cancelled':'failed'
          if(error instanceof ModelGatewayError)sent.receipt=error.receipt
          throw error
        }finally{journal.save()}
        checkScope()
        remainingInput-=reply.usage.inputTokens??0
        remainingOutput-=Math.max(1000,reply.usage.outputTokens??0)
        const {items,output}=decodePlan(reply,plan,turn,remaining)
        this.hooks.observe?.({request:turn.calls,menu:plan.menu.map(m=>m.items.map(i=>i.action.sample+'.'+i.action.op)),choices:output.select,refs:output.refs})
        turn.plan!.push(output.hypothesis)
        pendingReview=false
        turn.modelNote=output.interpretation
        turn.modelRefs=unique(output.refs)
        turn.modelChecks=checkModelFacts(file,turn,plan.refs)
        step({sample:turn.scope,title:'模型提出待核实的解释',purpose:output.hypothesis,outcome:output.test,source:'model',refs:output.refs,ms:reply.receipt.durationMs})
        if(!items.length){turn.stop='模型停止补查，当前解释保留为待复核意见';return}
        let added=0
        for(const item of items)if(await take(item))added++
        staleRounds=added?0:staleRounds+1
        if(staleRounds>=2){turn.stop='连续两轮没有取得可用的新记录，已停止';return}
      }
      turn.stop=turn.actions>=limits.actions?'工具预算已用完，已按末次取证更新本地判断':'三轮模型请求已用完，已按末次取证更新本地判断'
    }

    try {
      note(goals[intent(ask.goal)])
      if(ask.method==='local')await local()
      else if(frameQuestion(ask.goal)?.direct && !(inherited??ask.grant)?.fields.question){
        // 匿名请求不能因点名而改变栈窗口，发送原本的通用目录也无法回答指定帧的问题。
        turn.method='local'
        turn.stop='未授权发送本轮问题原文，仅在本机核对指定栈记录，未发出模型请求'
      }else await modeled()
    }catch(error){
      turn.stop=signal.aborted?'用户取消调查，已保留已完成的步骤':controls.signal.aborted?'本轮调查达到 90 秒上限':
        (ask.method==='model'?'模型调查已停用，本轮保留本地判断。':'调查中止。')+errorText(error)
      step({sample:turn.scope,title:'停止追加',purpose:'保护调查边界',outcome:turn.stop,source:'denied',refs:[],ms:0})
    }finally {
      clearTimeout(timeout)
    }
    if(pendingReview)turn.stop+='。末次工具记录未经模型复核'
    const result=interpret(file,turn)
    turn.answer=result.answer
    if(result.positionGap)turn.positionGap=result.positionGap
    turn.localRefs=result.refs
    turn.refs=unique([...result.refs,...(turn.modelRefs??[])])
    turn.endVersion=current(file)!.version
    turn.elapsedMs=Date.now()-t
    file.turns.push(turn)
    journal.save()
    return turn
  }
}
function validGrant(g:Grant,targets:Target[],p:Pick<Grant,'provider'|'configId'|'model'|'endpoint'>) {
  return g.projection===projectionVersion&&g.provider===p.provider&&g.configId===p.configId&&g.model===p.model&&g.endpoint===p.endpoint
    &&Date.parse(g.expires)>Date.now()&&targets.every(id=>g.scope.includes(id))
}
