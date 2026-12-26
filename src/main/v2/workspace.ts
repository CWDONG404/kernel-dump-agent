import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { z } from 'zod'
import {
  askTargets, current, type CaseFile, type IndexRow, type PermissionPreview, type Snapshot, type Activity,
  type Target, type Turn
} from '../../shared/v2/case'
import type { Request, ReportOptions, ReportPreview, CommandResult, ManualInput } from '../../shared/v2/desktop'
import { type ModelGateway } from './models'
import { type Vault } from './vault'
import { Journal, addSample, newCase, requireSample, summary } from './journal'
import { Collector, actionShape, errorText } from './collector'
import { Investigator, investigationInput, type Consent } from './agent'
import { EnginePool } from './bridge'
import { bindHandoff } from '../../shared/v2/handoff'
import { canFaultDetails } from '../../shared/v2/operation'
import { labIds, peerLab, type LabId } from '../../shared/v2/lab'
import { createExercise } from './replay'
import { createLab, rejectLabPath, removeLab, verifyLab } from './lab'
import { hashFile, inspect, verifyStamp } from './files'
import { describe, revise, subtype } from './judgment'
import { importantModules, SymbolManagement } from './symbol-management'
import { bugSummary, buildReport } from './reports'

const id=z.uuid()
const sample=z.enum(['A','B','C'])
const text=(max:number)=>z.string().trim().min(1).max(max)
export const reportShape=z.strictObject({names:z.boolean().optional(),versions:z.boolean().optional(),notes:z.boolean().optional()})
export const requestShape=z.discriminatedUnion('op',[
  z.strictObject({op:z.literal('demo'),branch:z.enum(['counterexample','similar','partial'])}),
  z.strictObject({op:z.literal('labSample'),scenario:z.enum(labIds).optional()}),
  z.strictObject({op:z.literal('pick'),append:z.boolean()}),
  z.strictObject({op:z.enum(['open','remove']),id}),
  z.strictObject({op:z.literal('rename'),title:text(80)}),
  z.strictObject({op:z.enum(['home','cancel','dismiss','probe','revoke','license'])}),
  z.strictObject({op:z.literal('consent'),id,allow:z.boolean()}),
  z.strictObject({op:z.literal('configure'),profile:z.strictObject({
    provider:z.enum(['openai','deepseek','kimi','compatible','ollama','lmstudio']),baseUrl:text(512),model:text(160),
    protocol:z.enum(['auto','chat','responses','ollama']),timeoutMs:z.int().min(1000).max(300000),
    keyMode:z.enum(['memory','encrypted','remove']).optional(),apiKey:z.string().max(8192).optional()
  })}),
  z.strictObject({op:z.literal('ask'),input:investigationInput}),
  z.strictObject({op:z.literal('manual'),entry:z.strictObject({sample,title:text(100),text:text(256*1024),
    state:z.enum(['queued','forwarded']).optional(),phase:text(64).optional(),moduleId:z.string().regex(/^m\d+$/).optional()})}),
  z.strictObject({op:z.literal('withdrawHandoff'),caseId:id,sample,ref:z.string().regex(/^E\d{3,12}$/)}),
  z.strictObject({op:z.literal('trial'),entry:z.strictObject({target:z.enum(['all','A','B','C']),build:text(100),scene:text(128),
    note:z.string().trim().max(2048),runs:z.int().min(1).max(1000000),outcome:z.enum(['pass','crash','notReached','missing'])})}),
  z.strictObject({op:z.literal('tool'),action:actionShape}),
  z.strictObject({op:z.enum(['addRoot','addPdb','download','retry','fingerprint','relink','locate']),sample}),
  z.strictObject({op:z.literal('cache'),sample,enabled:z.boolean()}),
  z.strictObject({op:z.literal('removeRoot'),sample,index:z.int().min(0).max(19)}),
  z.strictObject({op:z.literal('reuseRoot'),caseId:id,sample,source:sample,index:z.int().min(0).max(19),
    epoch:z.int().positive(),sourceEpoch:z.int().positive()}),
  z.strictObject({op:z.literal('reload'),sample,moduleId:z.string().regex(/^m\d+$/).optional()}),
  z.strictObject({op:z.enum(['export','copy']),caseId:id,token:id}),
  z.strictObject({op:z.literal('enhance'),source:z.enum(['download','file'])})
])
export interface Runtime { exe:string; dia:boolean; warning?:string }
export type Picker='dump'|'root'|'pdb'|'relink'|'package'
export interface Host {
  verify?:(runtime:Runtime)=>Promise<void>
  choose:(kind:Picker)=>Promise<string[]>
  output:(type:'export'|'copy',data:string,signal?:AbortSignal)=>Promise<boolean>
  locate:(file:string)=>void
  license:()=>Promise<void|string>
  enhance:(source:'download'|'file',confirm:Consent,signal:AbortSignal,update:(bytes:number,total:number)=>void)=>Promise<Runtime|undefined>
}
type StateUpdate=(state:Snapshot)=>void
type Gate={preview:PermissionPreview;resolve:(value:boolean)=>void}
class ImportIssue extends Error {}
export class Workspace {
  private journal?:Journal
  private pool?:EnginePool
  private activity?:Activity
  private abort?:AbortController
  private waiting?:Gate
  private reportTicket?:ReportPreview & {caseId:string;options:ReportOptions}
  private draft?:Turn
  private error?:string
  private importIssue=false
  private history:{items:IndexRow[];locked:number}
  private runtime?:Runtime
  private engineIssue?:string
  private closed=false
  constructor(
    private dataDir:string, private vault:Vault<CaseFile,IndexRow>,readonly gateway:ModelGateway,private host:Host,
    private publish:StateUpdate,initial?:Runtime,reason?:string
  ) {
    this.history=vault.list()
    if(initial)this.attach(initial)
    else this.engineIssue=reason??'本机引擎尚未就绪，请检查安装'
  }
  private attach(runtime:Runtime) {
    this.runtime=runtime
    this.engineIssue=runtime.warning
    this.pool?.close()
    this.pool=new EnginePool({exe:runtime.exe,scratch:join(this.dataDir,'scratch'),validate:async()=>this.host.verify?.(runtime)})
  }
  snapshot():Snapshot {
    const file=this.journal?.file??null
    const early=file?.samples.some(s=>s.status==='opening')?file.samples.filter(s=>s.open).map(describe):undefined
    return {file,history:this.history.items,locked:this.history.locked,temporary:this.vault.temporary,
      task:this.activity,preview:this.waiting?.preview,draft:this.draft,error:this.error,engine:!!this.runtime,dia:!!this.runtime?.dia,
      engineIssue:this.engineIssue,importIssue:this.importIssue,early}
  }
  private emit() {
    if(!this.closed)this.publish(this.snapshot())
  }
  private lastProgress=0
  private progress=(state:Omit<Activity,'at'>)=>{
    const previous=this.activity
    this.activity={...state,at:previous?.at??new Date().toISOString()}
    const now=performance.now()
    // 每次发布都带完整案件快照。仅节流同一阶段的数值变化，不吞掉首尾、换样本或阶段切换。
    if(previous?.target===state.target&&previous.label===state.label&&previous.total===state.total&&
      state.done!==undefined&&state.done>0&&state.done!==state.total&&now-this.lastProgress<350)return
    this.lastProgress=now
    this.emit()
  }
  private get active() {
    if(!this.journal)throw new Error('请先打开案件')
    return this.journal
  }
  private collector(){
    return new Collector(this.active,{pool:this.pool,progress:this.progress,latency:55})
  }
  private switchTo(journal?:Journal) {
    this.pool?.close()
    this.reportTicket=undefined
    this.journal=journal
  }
  private async create(file:CaseFile,signal:AbortSignal) {
    await this.vault.createProtected(file,summary(file),signal)
    this.switchTo(new Journal(file,this.vault))
  }
  private consent:Consent=(preview,signal)=>{
    signal.throwIfAborted()
    if(this.waiting)throw new Error('已有待处理的授权')
    return new Promise<boolean>(resolve=>{
      const reject=()=>gate.resolve(false)
      const gate:Gate={preview,resolve:answer=>{
        signal.removeEventListener('abort',reject)
        if(this.waiting===gate)this.waiting=undefined
        this.emit()
        resolve(answer&&!signal.aborted)
      }}
      signal.addEventListener('abort',reject,{once:true})
      this.waiting=gate
      this.emit()
    })
  }
  private async busy(label:string,work:(signal:AbortSignal)=>Promise<Partial<CommandResult>|void>):Promise<CommandResult>{
    if(this.closed||this.abort)return {ok:false,detail:'有一项操作正在进行，请先等待或停止'}
    this.error=undefined
    this.importIssue=false
    this.abort=new AbortController()
    const {signal}=this.abort
    this.progress({target:'all',label})
    let result:CommandResult={ok:true}
    try {
      result={ok:true,...await work(signal)}
    }catch(e){
      result=signal.aborted?{ok:true,detail:'已停止，现有记录保留'}:{ok:false,detail:errorText(e)}
      if(!signal.aborted) {
        this.error=result.detail
        this.importIssue=e instanceof ImportIssue
      }
    }finally{
      if(!this.closed) {
        try {
          const file=this.journal?.file
          if(file&&file.samples.some(s=>s.status==='opening')){
            for(const s of file.samples.filter(s=>s.status==='opening')){
              s.status=signal.aborted?'cancelled':'failed'
              s.error=signal.aborted?'已取消，可以稍后重试':this.error??'调查未完成'
            }
            revise(file,'初查中断')
          }
          if(file&&this.journal)this.journal.save()
          this.history=this.vault.list()
        }catch{
          this.error='本地案件写入失败。请检查磁盘空间和访问权限，当前视图可能尚未保存。'
          this.importIssue=false
          result={ok:false,detail:this.error}
        }
      }
      this.abort=undefined
      this.activity=undefined
      this.draft=undefined
      this.emit()
    }
    return result
  }
  private requireCase(caseId:string) {
    const journal=this.active
    if(this.closed||!id.safeParse(caseId).success||caseId!==journal.file.id)throw new Error('案件已变化，请重新打开相应内容')
    return journal
  }
  raw(caseId:string,ref:string) {
    return this.requireCase(caseId).raw(z.string().max(20).regex(/^E\d{3,}$/).parse(ref))
  }
  report(caseId:string,input:ReportOptions):ReportPreview {
    const file=this.requireCase(caseId).file
    const judgment=current(file)
    if(!judgment)throw new Error('初查完成后才可导出')
    const options=reportShape.parse(input)
    const view={html:buildReport(file,options),summary:bugSummary(file,options),version:judgment.version,token:randomUUID()}
    const previous=this.reportTicket
    // 任务开始时 UI 可能同步刷新同一份预览。内容及选项都相同时沿用仍未使用的令牌。
    if(this.abort&&previous?.caseId===caseId&&previous.version===view.version&&
       previous.html===view.html&&previous.summary===view.summary&&JSON.stringify(previous.options)===JSON.stringify(options)){
      return {...view,token:previous.token}
    }
    this.reportTicket={...view,caseId,options}
    return view
  }
  private consumeReport(caseId:string,token:string) {
    const file=this.requireCase(caseId).file
    const ticket=this.reportTicket
    if(!ticket||ticket.caseId!==caseId||ticket.token!==token)throw new Error('报告预览已失效，请重新预览')
    // 同版判断下仍可能有新增调查记录。核对两种输出的完整内容，只交付原先预览的文本。
    this.reportTicket=undefined
    if(current(file)?.version!==ticket.version||buildReport(file,ticket.options)!==ticket.html||
       bugSummary(file,ticket.options)!==ticket.summary)throw new Error('报告内容已变化，请重新预览')
    return ticket
  }
  private async startLab(signal:AbortSignal,scenario:LabId='access-v1'){
    if(!this.runtime)throw new Error('实读演练需要本机 DbgEng。'+(this.engineIssue??'调试引擎不可用。'))
    if(this.vault.temporary)throw new Error('实读演练需要本地历史可用，请先恢复安全存储或使用合成回放。')
    this.progress({target:'all',label:'在本机生成'+(peerLab(scenario)?'三':'两')+'份合成转储'})
    const file=await createLab(this.dataDir,signal,scenario)
    try{
      signal.throwIfAborted()
      await this.create(file,signal)
    }catch(error){
      await removeLab(this.dataDir,file)
      throw error
    }
    await this.collector().initial(file.samples,signal)
    const failed=file.samples.find(s=>s.status==='failed'||!canFaultDetails(s))
    if(failed)throw new Error('实读演练未完成，样本 '+failed.id+' 未能通过 DbgEng 核实现场。'+(failed.error??'请检查本机引擎后重试。'))
  }
  private async importFiles(paths:string[],append:boolean,signal:AbortSignal){
    const list=z.array(z.string().min(1).max(32767)).min(1).max(3).parse(paths)
    if(!this.runtime)throw new Error(this.engineIssue??'调试引擎不可用')
    const existing=append?this.active.file:null
    if(existing?.replay)throw new Error('教学材料与本机案件必须分开。请新建案件。')
    if(existing?.lab)throw new Error('不能向实读演练追加其他转储，请新建案件。')
    if((existing?.samples.length??0)+list.length>3)throw new Error('当前案件不能超过三份样本')
    for(const path of list)rejectLabPath(this.dataDir,path)
    // 报出不合格文件在本次选择中的位置，避免在错误提示里列出完整本机路径。全部核对通过再建案。
    const checked=await Promise.allSettled(list.map(inspect))
    signal.throwIfAborted()
    const failures=checked.flatMap((r,i)=>{
      if(r.status==='fulfilled')return []
      const reason=r.reason
      const detail=reason instanceof Error&&!('code' in reason)?errorText(reason):'无法完整读取文件头，请检查原件和读取权限。'
      return [(list.length>1?'第 '+(i+1)+' 份 · ':'')+detail]
    })
    if(failures.length)throw new ImportIssue(failures.join('\n'))
    const infos=checked.flatMap(r=>r.status==='fulfilled'?[r.value]:[])
    if(!existing)await this.create(newCase(infos[0]!.name.replace(/\.dmp$/i,'').slice(0,64)+(list.length>1?' · '+list.length+' 份转储':'')),signal)
    const samples=infos.map(info=>addSample(this.active.file,info))
    this.active.save()
    await this.collector().initial(samples,signal)
  }
  drop(paths:string[],append:boolean){
    return this.busy('验证文件头',signal=>this.importFiles(paths,append,signal))
  }
  private manual(input:ManualInput) {
    const journal=this.active
    const s=requireSample(journal.file,input.sample)
    const old=s.waits
    if(input.state&&s.symbolSnapshot)throw new Error('当前仅保留上次符号视图。请先重新加载符号，或仅保存原始观察。')
    if(input.state&&old?.value.origin==='replay'&&old.value.state!=='unknown')
      throw new Error('不能以人工标注替代已取得的合成交接事件。可仅保存原始观察。')
    const m=s.modules.find(m=>m.id===input.moduleId&&m.loaded)
    if(input.state&&(!s.power?.value.irp||subtype(s)!==3||!input.phase||!m||!s.power.value.layers.some(l=>l.moduleId===m.id)))throw new Error('交接标注必须绑定本样本的电源请求、栈层和操作阶段')
    const binding=input.state?bindHandoff(s,m!.id):undefined
    const entry=journal.add(s.id,{title:input.title,detail:'用户提供的补充记录，尚未独立核实',op:'manual',source:'manual',
      coverage:'complete',replaces:input.state?old?.ref:undefined},{...input,binding,
        receivedAt:{opening:s.open?.ref,epoch:s.epoch,version:current(journal.file)?.version}})
    if(input.state) s.waits={ref:entry.id,value:{state:input.state,phase:input.phase!,owner:m!.name,binding,basis:'用户提供了外部手工标注，仍需独立核实。',origin:'manual'}}
    revise(journal.file,'人工补证',[s.id+' · 收到人工记录 '+entry.id+'，原始观察未被修改'])
    return entry.id
  }

  private withdrawHandoff(caseId:string,target:Target,ref:string) {
    const journal=this.requireCase(caseId)
    const file=journal.file
    const s=requireSample(file,target)
    const old=s.waits
    const records=file.evidence.filter(e=>e.id===ref)
    const record=records[0]
    if(!old||old.ref!==ref||old.value.origin!=='manual'||!['queued','forwarded'].includes(old.value.state)||
      records.length!==1||record?.source!=='manual'||record.op!=='manual'||record.target!==s.id||
      file.evidence.some(e=>e.replaces===ref))
      throw new Error('该记录不是此样本当前的人工交接方向，请重新打开回填窗口核对。')
    // 旧绑定只进入本地撤回凭据。即使符号已失效、设备槽不再可读，也不得要求用户重新构造绑定。
    const {state,phase,owner,binding}=old.value
    const row=journal.add(s.id,{op:'manual',source:'manual',title:'撤回人工交接标注 · '+ref,
      detail:'原记录保留，先前方向不再参与当前判断。',coverage:'complete',replaces:ref},{
      action:'withdrawHandoff',sample:s.id,withdrawn:{ref,epoch:record.epoch,state,phase,owner,binding:binding??null},
      receivedAt:{opening:s.open?.ref,epoch:s.epoch,version:current(file)?.version}
    })
    // 用明确的证据缺口代替旧方向，不保留任何可在符号恢复后重新绑定的设备、线程或阶段。
    s.waits={ref:row.id,value:{origin:'manual',state:'unknown',phase:'',basis:'人工交接标注已撤回，当前方向未知。'}}
    revise(file,'撤回人工交接标注',[s.id+' · '+row.id+' 撤回 '+ref+' 的方向，原记录保留'])
    return row.id
  }

  async request(raw:unknown):Promise<CommandResult> {
    const parsed=requestShape.safeParse(raw)
    if(!parsed.success)return {ok:false,detail:'请检查必填内容、选项或参数格式'}
    const r:Request=parsed.data
    if(r.op==='cancel'){this.abort?.abort();this.pool?.close();return {ok:true}}
    if(r.op==='dismiss'){this.error=undefined;this.importIssue=false;this.emit();return {ok:true}}
    if(r.op==='consent'){
      if(!this.waiting||this.waiting.preview.id!==r.id)return {ok:false,detail:'预览已经失效'}
      this.waiting.resolve(r.allow)
      return {ok:true}
    }
    if(r.op==='license'){
      try{
        const detail=await this.host.license()
        return detail?{ok:true,detail}:{ok:true}
      }catch{return {ok:false,detail:'无法打开许可文件，请检查安装目录与许可原件'}}
    }
    if(r.op==='revoke'){
      if(this.journal){
        if(this.abort&&this.draft?.method==='model')this.abort.abort()
        delete this.journal.file.grant
        this.journal.save()
        this.emit()
      }
      return {ok:true,detail:'模型授权已撤销。已发送的请求无法撤回。'}
    }
    return this.busy('处理操作',async signal=>{
      if(r.op==='labSample')return this.startLab(signal,r.scenario)
      if(r.op==='demo'){
        const file=createExercise(r.branch)
        await this.create(file,signal)
        await this.collector().initial(file.samples,signal)
        return
      }
      if(r.op==='pick'){
        if(r.append&&this.active.file.lab)throw new Error('不能向实读演练追加其他转储，请新建案件。')
        const paths=await this.host.choose('dump')
        if(paths.length)await this.importFiles(paths,r.append,signal)
        return
      }
      if(r.op==='home'){this.switchTo();return}
      if(r.op==='open'){
        const journal=new Journal(this.vault.load(r.id),this.vault)
        journal.recover()
        if(journal.file.samples.some(s=>s.waits?.value.origin==='manual')){
          const previous=current(journal.file)
          if(revise(journal.file,'重新核实人工记录的请求绑定')!==previous)journal.save()
        }
        this.switchTo(journal)
        return
      }
      if(r.op==='remove'){
        const lab=this.history.items.some(row=>row.id===r.id&&row.lab)?this.vault.load(r.id):undefined
        if(this.journal?.file.id===r.id)this.switchTo()
        this.vault.remove(r.id)
        if(lab)return {detail:await removeLab(this.dataDir,lab)?
          '已移除实读演练及其合成转储。':'已移除演练历史。未能完整清理演练目录，变化或无法核验的文件会保留。'}
        return {detail:'已移除本地案件。原始文件、公共缓存和已导出的副本保持不变。'}
      }
      if(r.op==='enhance'){
        if(this.runtime?.dia)return {detail:'专业符号组件已就绪'}
        const runtime=await this.host.enhance(r.source,this.consent,signal,(done,total)=>this.progress({target:'all',label:'准备开发者符号组件',done,total}))
        if(runtime){this.attach(runtime);return {detail:'已验证开发者组件。请在符号中心重载目标以更新调查。'}}
        return
      }
      if(r.op==='configure'){
        await this.gateway.saveSettings(r.profile)
        if(this.journal)delete this.journal.file.grant
        return {detail:'模型配置已保存，尚未发送请求。'}
      }
      if(r.op==='probe'){
        const settings=await this.gateway.getSettings()
        const allow=await this.consent({id:randomUUID(),kind:'probe',title:'测试模型能力',destination:settings.baseUrl,
          detail:'不会发送案件数据。即使是本机地址，服务也可能转发请求。测试可能产生费用。',
          payload:JSON.stringify({model:settings.model,protocol:settings.protocol,checks:['连通性','函数调用','结构化结果','必要时尝试 JSON 模式'],data:'内置合成问题与随机校验码'},null,2),
          budget:'最多 5 次请求，每次最多 1024 输出 token'},signal)
        if(!allow)return {detail:'已放弃测试'}
        this.progress({target:'all',label:'正在探测协议与工具能力'})
        await this.gateway.testConnection(signal)
        return {detail:'测试完成，请核对实际支持的能力。'}
      }
      const journal=this.active
      const file=journal.file
      if(r.op==='rename'){file.title=r.title;return}
      if(r.op==='export'||r.op==='copy'){
        const view=this.consumeReport(r.caseId,r.token)
        signal.throwIfAborted()
        const saved=await this.host.output(r.op,r.op==='export'?view.html:view.summary,signal)
        if(saved)return {detail:r.op==='copy'?'缺陷摘要已复制到剪贴板':'独立 HTML 报告已保存'}
        return
      }
      if(r.op==='trial'){
        if(r.entry.target!=='all')requireSample(file,r.entry.target)
        const entry=journal.add(r.entry.target,{op:'experiment',title:'复测记录',detail:r.entry.build+' · '+r.entry.scene+' · '+r.entry.runs+' 次',
          source:'manual',coverage:'complete'},r.entry)
        file.experiments.push({...r.entry,id:randomUUID(),at:entry.at,ref:entry.id})
        const target=r.entry.target==='all'?'全案':'样本 '+r.entry.target
        const outcome={pass:'到达目标未复现',crash:'复现蓝屏',notReached:'未到达目标路径',missing:'结果缺失'}[r.entry.outcome]
        revise(file,'记录复测',[target+' · '+outcome+' '+r.entry.runs+' 次 · '+entry.id+'，保留原判断'])
        return {ref:entry.id,detail:'复测记录已保存'}
      }
      if(r.op==='manual')return {ref:this.manual(r.entry),detail:'已单独标记为人工补证'}
      if(r.op==='withdrawHandoff')return {ref:this.withdrawHandoff(r.caseId,r.sample,r.ref),detail:'已撤回该方向，原记录和历史判断保留。'}
      if(file.lab){
        if(!['ask','tool','retry','reload','locate'].includes(r.op))
          throw new Error('实读演练仅使用本机生成的合成转储，不支持重新关联、添加外部符号或下载缓存。')
        if(!this.runtime)throw new Error('实读演练需要本机 DbgEng，当前仅可查看历史。')
        await verifyLab(this.dataDir,file,signal)
      }
      const collector=this.collector()
      if(r.op==='ask'){
        const retained=file.samples.find(s=>s.symbolSnapshot&&askTargets(r.input.scope).includes(s.id))
        if(retained?.symbolSnapshot)throw new Error(retained.symbolSnapshot.reason)
        await new Investigator(collector,{model:this.gateway,consent:this.consent,update:(turn,label)=>{
          this.draft=turn
          this.progress({target:turn.scope,label})
        }}).ask(r.input,signal)
        return
      }
      if(r.op==='tool'){
        const start=file.evidence.length
        try{
          await collector.run(r.action,'用户发起的只读查询',signal,true)
        }catch(error){
          if(!signal.aborted)throw error
        }
        // 工具强制实读一次，前后可能伴有重开、符号核验等独立记录。不能借用上一条记录或维护操作的状态。
        const rows=file.evidence.slice(start).filter(e=>e.target===r.action.sample)
        const item=rows.find(e=>e.op===r.action.op)
        if(item)revise(file,item.target+' · '+item.title)
        if(signal.aborted){
          const cancelled=rows.findLast(e=>e.coverage==='cancelled')
          const kept=item&&(item.coverage==='complete'||item.coverage==='partial')
          return {ok:false,coverage:'cancelled',ref:cancelled?.id,
            detail:kept?'已保留查询记录 '+item.id+'，后续复核已停止。':'已停止查询，现有记录保留。'}
        }
        if(!item)throw new Error('未取得本次查询记录，请检查调试会话')
        return {ok:item.coverage==='complete'||item.coverage==='partial',coverage:item.coverage,ref:item.id,detail:item.detail}
      }
      if(!('sample' in r))throw new Error('无效操作')
      const s=requireSample(file,r.sample as Target)
      const management=new SymbolManagement(collector,join(this.dataDir,'public-cache'),this.consent,this.progress)
      if(file.replay)throw new Error('合成练习没有对应的本地文件')
      switch(r.op){
        case 'fingerprint':{
          const ref=await collector.fingerprint(s,signal)
          return {ref,detail:'已补算完整 SHA-256，原有调查证据未被替换。'}
        }
        case 'retry':
          if(s.symbolSnapshot&&s.open)await collector.resymbol(s,importantModules(s),signal,'按当前授权重新调查')
          else await collector.retry(s,signal)
          break
        case 'locate':await verifyStamp(s.file);this.host.locate(s.file.path);break
        case 'relink':{
          if(!s.file.sha256)throw new Error('原件未保留完整指纹，请新建案件以避免错误关联')
          const [path]=await this.host.choose('relink')
          if(!path)return
          rejectLabPath(this.dataDir,path)
          const data=await inspect(path)
          if(data.bytes!==s.file.bytes)throw new Error('所选文件长度与原件不符，已保留原记录')
          data.sha256=s.file.sha256
          await hashFile(data,signal,(done)=>this.progress({target:s.id,label:'核对新位置的文件内容',done,total:data.bytes}))
          signal.throwIfAborted()
          this.pool?.close(s.id)
          s.file=data
          journal.add(s.id,{op:'relink',source:'file',title:'重新关联原件',detail:'完整 SHA-256 一致',coverage:'complete'},data)
          return {detail:'文件内容一致，已更新本机位置。'}
        }
        case 'addRoot':{
          const dirs=await this.host.choose('root')
          if(dirs.length)await management.configure(s,[...dirs,...s.roots],signal,'更新本地符号目录')
          break
        }
        case 'reuseRoot':return management.reuse(s,r,signal)
        case 'removeRoot':
          if(!s.roots[r.index])throw new Error('目录顺序有变化，请重新选择')
          await management.configure(s,s.roots.filter((_,i)=>i!==r.index),signal,'移除本地符号目录')
          break
        case 'addPdb':{
          const [path]=await this.host.choose('pdb')
          if(path)return management.includePdb(s,path,signal)
          break
        }
        case 'download':return {detail:await management.public(s,signal)}
        case 'cache':
          if(r.enabled&&!s.publicRoots?.length)throw new Error('尚未获取本案的公共缓存')
          await management.configure(s,s.roots,signal,r.enabled?'启用本案已核实的公共缓存':'停止使用公共缓存',
            [],{publicSymbols:r.enabled,publicRoots:s.publicRoots})
          break
        case 'reload':
          await collector.resymbol(s,r.moduleId?[r.moduleId]:importantModules(s),signal,'重新核实符号')
          return {detail:'已复核本样本的符号与现场，详见版本记录。'}
      }
    })
  }
  close(){
    this.closed=true
    this.reportTicket=undefined
    this.abort?.abort()
    this.pool?.close()
    this.vault.close()
  }
}
