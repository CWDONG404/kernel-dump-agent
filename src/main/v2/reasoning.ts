import {
  actionNames,askTargets,current,pairNames,roleNames,scopeLabel,strengthNames,symbolNames,unique,
  type Action,type AskScope,type CaseFile,type Finding,type Hypothesis,type Sample,type Turn
} from '../../shared/v2/case'
import { actionKey } from './collector'
import { activeSite, compareHandoff, compareTargets, handoff } from '../../shared/v2/handoff'
import { diagnostic } from '../../shared/v2/live'
import { currentObservations, moduleRecordOps, observationView, uniqueEvidence } from '../../shared/v2/module-record'
import { failedPageAttempt, ioLimit, pageCheck, pageFailure } from '../../shared/v2/inpage'
import { accessModule, isInPage, canFaultDetails, canPowerDetails, linkedThread, powerThreadVerified, threadLabel } from '../../shared/v2/operation'
import { compareFaultSites,exceptionFamily,folded,isSystemPath,moduleKey,otherThreadHit,resolveModule,subtype } from './judgment'
import { driverQuestion, localFocus, namedReview, nextNamed } from './named'
import { findPeer, peerQuestion } from './access-peer'
import { frameAnswer, frameQuestion } from './frame-window'
import { alternateThreads, threadChoices, threadProgress } from './thread-progress'

export type Goal='compare'|'disprove'|'deeper'|'threads'|'symbols'|'release'|'handoff'|'explain'|'choose'|'participants'|'peer'|'other'
export const goals:Record<Goal,string>={
  compare:'比较共同故障机制',disprove:'寻找反例',deeper:'追加调查',threads:'复查相关线程',symbols:'评估符号与证据覆盖',
  release:'核对新版本和复测',handoff:'评估研发交接缺口',explain:'解释现有判断',choose:'选择最有信息量的样本',peer:'按异常访问位置选择对照',
  participants:'梳理其他参与路径',other:'分析用户问题'
}
export function intent(text:string):Goal {
  // 文件名中的 Thread、Symbol 等不属于提问意图，也不能通过意图标签外发。
  text=driverQuestion(text)?.clean??text
  if(peerQuestion(text))return 'peer'
  const patterns:[RegExp,Goal][]=[
    [/其他线程|线程|thread|并发|锁主|持锁|锁等待|工作队列/i,'threads'],
    [/反例|反证|推翻|排除|受害|质疑|提前破坏|反驳|证伪|相反|disprove|refut|victim|counterexam/i,'disprove'],
    [/符号|pdb|symbol|类型|字段|私有/i,'symbols'],
    [/修复|回退|回滚|复测|新版本|升级|还存在|retest|rollback|regress/i,'release'],
    [/最值得|优先分析|先查|先看|哪(一|个)份|哪个样本|which (dump|sample)/i,'choose'],
    [/合并|共同|同一|相同|重复|相似|对比|比较|差异|关联|异同|几次|两次|合查|分查|compare|same|different|duplicate/i,'compare'],
    [/交接|复现|还缺|提交|缺陷单|研发|下一轮|复测方案|工单|报告|handoff/i,'handoff'],
    [/其他驱动|别的驱动|还有谁|哪些模块|上下游|哪些驱动|参与|other driver/i,'participants'],
    [/继续|补查|深挖|深入|调查|再查|检查|队列|交接记录|电源目标|目标状态|完成回调|访问目标|目标地址|调入|分页|下层状态|I\/O\s*(?:状态|错误)|in[ -]?page|investigate|dig|deeper|follow.up|power state|completion routine|access target/i,'deeper'],
    [/实时转储|是否蓝屏|能证明发生蓝屏|live[ -]?dump|为什么|怎么|哪|嫌疑|分析|原因|结论|依据|解释|什么|why|what|explain/i,'explain']
  ]
  return patterns.find(([pat])=>pat.test(text))?.[1]??'other'
}
export function inScope(file:CaseFile,scope:AskScope) {
  const targets=askTargets(scope)
  const selected=file.samples.filter(s=>targets.includes(s.id))
  // 在入口校验以外，独立生成工具菜单时也不能将无效的双选静默降为单份。
  if(targets.length===2&&(selected.length!==2||selected[0]!.id===selected[1]!.id))return []
  return selected
}
export function pairsInScope(file:CaseFile,scope:AskScope){
  const ids=new Set(inScope(file,scope).map(s=>s.id))
  return current(file)?.pairs.filter(p=>ids.has(p.left)&&ids.has(p.right)&&p.left!==p.right)??[]
}
export function evidenceInScope(file:CaseFile,scope:AskScope){
  const ids=new Set(inScope(file,scope).map(s=>s.id))
  return new Set(file.evidence.filter(e=>e.source!=='model'&&(e.target==='all'?scope==='all':ids.has(e.target))).map(e=>e.id))
}
export function prioritize(file:CaseFile,scope:AskScope,goal:Goal) {
  const selected=inScope(file,scope)
  function value(s:Sample){
    if(!s.open)return -100
    const peers=selected.filter(t=>t!==s)
    if(peers.some(t=>t.file.sha256&&t.file.sha256===s.file.sha256&&t.id<s.id))return -50
    let score=/small|mini|triage/i.test(s.open.value.dumpClass)?0:2
    if(goal==='threads')score+=s.threads?0:3
    if(s.power?.value.layers.length)score+=2
    if(s.fault?.value.contextIP==='mismatch')score+=4
    if(s.waits)score-=5
    if(!s.waits&&peers.some(t=>t.waits&&t.waits.value.state!=='unknown'))score+=4
    if(s.threads?.value.scope==='unavailable')score-=1
    return score
  }
  return selected.sort((a,b)=>value(b)-value(a))
}

export interface Option {action:Action; purpose:string; group:'交接'|'操作'|'线程'|'路径'|'类型'|'版本'}
function targetQuestion(goal:Goal,query:string) {
  return ['deeper','compare','explain','other'].includes(goal)&&
    /访问(?:的)?(?:目标|地址)|被访问(?:的)?地址|access (?:target|address)|调入|分页失败|下层状态|I\/O\s*(?:状态|错误)|in[ -]?page/i.test(query)&&
    !/反证|反例|推翻|排除|受害|并发|继续(?:深挖|调查|追查)|根因|来源|上游|其他驱动|还有谁|[.](?:sys|dll|exe)\b/i.test(query)
}
export function options(file:CaseFile,scope:AskScope,query:string,includeQuestion=true):Option[]{
  const list:Option[]=[]
  const queues:ReturnType<typeof threadChoices>[]=[]
  const goal=intent(query)
  const named=new Set(includeQuestion?driverQuestion(query)?.keys:[])
  for(const s of prioritize(file,scope,goal)) {
    const {id:sample}=s
    if(!s.open||s.symbolSnapshot||s.status==='opening'||s.status==='failed'||s.status==='cancelled')continue
    const add=(group:Option['group'],params:Omit<Action,'sample'>,purpose:string)=>{
      const action:Action={sample,...params}
      if(!s.actions[actionKey(action)])list.push({action,purpose,group})
    }
    if(file.replay&&s.power?.value.irp&&!s.waits) {
      const peer=inScope(file,scope).find(t=>t!==s&&t.waits&&t.waits.value.state!=='unknown')
      add('交接',{op:'wait'},peer?'用本机请求验证 '+peer.id+' 的交接解释在此处是否成立':'区分请求尚未发送与已向下交接，先查覆盖充分的快照')
    }
    if(!file.replay&&canPowerDetails(s)&&!s.power?.value.detailed)
      add('操作',{op:'powerDetails'},subtype(s)===3?'区分当前层请求的目标状态，核对完成回调及关联线程':'核对 PnP 持锁线程当时的调度状态与等待原因码')
    if(!file.replay&&canFaultDetails(s)&&!s.fault?.value.detailed&&!failedPageAttempt(file,s))
      add('操作',{op:'faultDetails'},isInPage(s)?'核对异常记录第三个参数中的下层 I/O 状态，区分超时、设备错误与资源不足':'核对访问目标的地址类别、映像范围与转储可读性，和故障指令分别记录')
    const queue=threadChoices(file,s)
    queues.push(queue)
    list.push(...queue.items)
    const nt=s.modules.find(m=>m.loaded&&/^(nt|ntoskrnl|ntkrnlmp)$/i.test(folded(m.name)))
    if(!file.replay&&nt){
      const checks=subtype(s)===3?[['_IRP','Tail'],['_IO_STACK_LOCATION','DeviceObject'],['_DEVICE_OBJECT','DriverObject']]:
        subtype(s)===4?[['_ETHREAD','Tcb'],['_KTHREAD','WaitReason']]:exceptionFamily(s.open.value.code)?[['_EXCEPTION_RECORD','ExceptionAddress'],['_CONTEXT','Rip']]:[['_KTHREAD','WaitReason']]
      for(const [name,field] of checks)add('类型',{op:'lookup',moduleId:nt.id,kind:'field',name,field},'实测 '+name+'.'+field+' 是否可解析，区分类型缺失与对象页缺失')
    }
    const ids=unique([s.fault?.value.moduleId,accessModule(s)?.id,...(s.power?.value.layers.flatMap(l=>[l.moduleId,l.completionModuleId])??[]),...s.stacks.flatMap(st=>st.value.frames.map(f=>f.moduleId)),nt?.id])
    const modules=s.modules.filter(m=>m.loaded&&(ids.includes(m.id)||named.has(moduleKey(m.name)))&&
      !s.actions[actionKey({sample,op:'module',moduleId:m.id})])
    for(const m of modules.sort((a,b)=>Number(named.has(moduleKey(b.name)))-Number(named.has(moduleKey(a.name)))||
      Number(isSystemPath(a.name))-Number(isSystemPath(b.name))).slice(0,8)) {
      add('版本',{op:'module',moduleId:m.id},'核对参与模块的版本与符号身份，避免仅按同名归组')
    }
  }
  return alternateThreads(list,queues)
}

/** 无模型时只做明确可解释的调查规则。每次新读后根据已知事实重建选项。 */
export function nextLocal(file:CaseFile,turn:Turn):Option|undefined {
  if(frameQuestion(turn.goal)?.direct)return
  const goal=intent(turn.goal)
  const named=localFocus(file,turn.scope,turn.goal,turn.startVersion)
  const peer=peerQuestion(turn.goal)
  const targetOnly=targetQuestion(goal,named?.clean??turn.goal)
  if(!peer&&!targetOnly&&!['disprove','threads','deeper','compare','symbols','participants'].includes(goal))return
  const selected=inScope(file,turn.scope)
  const attempted=new Set(turn.steps.flatMap(st=>st.action?[actionKey(st.action)+'@'+st.action.sample]:[]))
  const candidates=options(file,turn.scope,turn.goal).filter(o=>{
    if(attempted.has(actionKey(o.action)+'@'+o.action.sample))return false
    const s=selected.find(s=>s.id===o.action.sample)!
    // 本地规则对完全重复的文件只补查一次，显式指定单个样本时仍可查询。
    return !!peer&&!named||!selected.some(t=>t.file.sha256&&s.file.sha256===t.file.sha256&&t.id<s.id)
  })
  if(named)return nextNamed(file,selected,named,goal,candidates,targetOnly)
  if(peer){
    const {next,purpose}=findPeer(file,selected,peer.id)
    const choice=candidates.find(o=>o.action.op==='faultDetails'&&o.action.sample===next)
    return choice&&purpose?{...choice,purpose}:undefined
  }
  if(targetOnly) {
    const io=/调入|分页失败|下层状态|I\/O\s*(?:状态|错误)|in[ -]?page/i.test(turn.goal)
    return candidates.find(o=>o.action.op==='faultDetails'&&(!io||selected.some(s=>s.id===o.action.sample&&isInPage(s))))
  }
  const first=(group:Option['group'])=>candidates.find(o=>o.group===group)
  const thread=()=>candidates.find(o=>o.group==='线程'&&!o.action.offset)??
    candidates.find(o=>o.group==='线程'||o.group==='路径')
  if(goal==='symbols'){
    if(file.replay||!/(检查|实测|核查|核实|补查|验证|check|probe)/i.test(turn.goal))return
    if(turn.actions>=Math.min(6,selected.length*2))return
    return first('类型')??first('版本')
  }
  if(goal==='threads'||goal==='participants'){
    if(goal==='participants'&&first('操作'))return first('操作')
    if(goal==='threads'){
      const holder=candidates.find(o=>o.group==='操作'&&selected.some(s=>s.id===o.action.sample&&subtype(s)===4&&!linkedThread(s)))
      if(holder)return holder
    }
    // 先给每个样本枚举机会，再读取等待线程。翻页也消耗预算。
    return thread()??(goal==='participants'?first('版本'):undefined)
  }
  if(first('交接'))return first('交接')
  if(file.replay&&goal==='compare')return
  if(file.replay&&goal==='disprove'&&selected.every(s=>s.waits)){
    if(turn.steps.some(st=>st.action?.op==='wait'))return
  }
  if(goal==='compare'&&(selected.length<2||selected.some(s=>diagnostic(s.open?.value.code))))return
  if(goal==='compare'&&selected.length>1&&selected.every(s=>s.file.sha256&&s.file.sha256===selected[0]!.file.sha256))return
  if(first('操作'))return first('操作')
  if(goal==='compare'&&selected.length===2) {
    const [left,right]=selected as [Sample,Sample]
    const fault=compareFaultSites(left,right)
    if(isInPage(left)&&isInPage(right))return
    if(compareTargets(left,right)==='different'||fault?.targetClassAligned===false||fault?.targetNameAligned===false)return
  }
  const need=selected.some(s=>s.open&&!s.waits)
  if(!need&&goal==='compare')return
  return thread()??
    candidates.find(o=>o.group==='类型'&&!turn.steps.some(st=>st.action?.op==='lookup'&&st.sample===o.action.sample))??
    candidates.find(o=>o.group==='版本'&&!turn.steps.some(st=>st.action?.op==='module'&&st.sample===o.action.sample))
}
export function hypotheses(file:CaseFile,scope:AskScope,query='',start?:number):Hypothesis[] {
  const result:Hypothesis[]=[]
  const j=current(file)
  if(!j)return []
  const raw=inScope(file,scope)
  const named=localFocus(file,scope,query,start)
  if(named)return namedReview(file,raw,named).hypotheses
  const peer=peerQuestion(query)
  if(peer){
    const h=findPeer(file,raw,peer.id).hypothesis
    if(h)result.push(h)
  }
  const samples=raw.map(s=>observationView(file,s))
  for(const pair of pairsInScope(file,scope)) {
    if(pair.kind==='duplicate')continue
    const a=samples.find(s=>s.id===pair.left)!,b=samples.find(s=>s.id===pair.right)!
    if(diagnostic(a.open?.value.code)||diagnostic(b.open?.value.code)){
      result.push({id:'L'+a.id+b.id,title:a.id+' 与 '+b.id+' 都有独立的系统停止记录',
        prediction:'分别核对同机事件、采集时间和重启记录。实时转储本身不能证明蓝屏。',
        verdict:'blocked', support:[],against:[],next:pair.next})
      continue
    }
    if(isInPage(a)&&isInPage(b)){
      const x=pageFailure(a), y=pageFailure(b)
      const evidence=unique([a.open?.ref,b.open?.ref,a.fault?.ref,b.fault?.ref])
      const compared=x&&y?x.code===y.code:undefined
      result.push({id:'I'+a.id+b.id,title:a.id+' 与 '+b.id+' 调入失败时的下层 I/O 状态相同',
        prediction:'两份异常记录的第三个参数应为同一个有效错误码，状态相同仍不能推断设备或根因相同。',
        verdict:compared===true?'supported':compared===false?'challenged':'blocked',
        support:compared===true?evidence:[],against:compared===false?evidence:[],next:pair.next})
    }
    if(subtype(a)===3&&subtype(b)===3) {
      const comparison=compareHandoff(a,b)
      const aligned=comparison.comparable&&pair.kind!=='unknown'
      const positive=aligned?unique([a,b].map(s=>s.waits?.value.state==='queued'?s.waits.ref:null)):[]
      const negative=aligned?unique([a,b].map(s=>s.waits?.value.state==='forwarded'?s.waits.ref:null)):[]
      result.push({id:'P'+a.id+b.id,title:a.id+' 与 '+b.id+' 都停在同一层的发送前队列'+(comparison.manual?'（人工标注，待复核）':''),
        prediction:'两台机器都应在同一阶段保留未交接的请求和未满足的依赖。',
        verdict:!aligned?'blocked':negative.length?'challenged':pair.kind==='joint'?'supported':'open',
        support:positive,against:negative,next:pair.next})
      if(!file.replay&&(canPowerDetails(a)||canPowerDetails(b)||a.power?.value.detailed||b.power?.value.detailed)){
        const evidence=unique([a.open?.ref,b.open?.ref,a.power?.ref,b.power?.ref,
          a.moduleRefs[activeSite(a)?.module.id??''],b.moduleRefs[activeSite(b)?.module.id??'']])
        result.push({id:'D'+a.id+b.id,title:a.id+' 与 '+b.id+' 的当前请求目标状态一致',
          prediction:'各自当前层的电源状态类别和目标编号都应相同。相同也不代表交接时序一致。',
          verdict:comparison.target==='same'?'supported':comparison.target==='different'?'challenged':'blocked',
          support:comparison.target==='same'?evidence:[],against:comparison.target==='different'?evidence:[],next:pair.next})
      }
    } else if(subtype(a)===4&&subtype(b)===4){
      const x=linkedThread(a),y=linkedThread(b)
      const both=x?.state===5&&y?.state===5
      const known=both&&x.waitReason!==undefined&&y.waitReason!==undefined
      const same=known&&x.waitReason===y.waitReason
      const different=x?.state===2||y?.state===2||known&&!same
      const refs=unique([a.open?.ref,b.open?.ref,...x?.refs??[],...y?.refs??[]])
      result.push({id:'P'+a.id+b.id,title:a.id+' 与 '+b.id+' 的 PnP 持锁线程均处于相同原因码的等待态',
        prediction:'两份现场应分别记录等待态和相同的原因码。这仍然不能证明等待对象相同。',
        verdict:same?'supported':different?'challenged':'blocked',support:same?refs:[],against:different?refs:[],
        next:'分别核对持锁线程的实际等待对象和阻塞时序。'})
    } else {
      result.push({id:'P'+a.id+b.id,title:a.id+' 与 '+b.id+' 的故障位置可以对齐',
        prediction:'归一化后模块映像、偏移和异常条件应相符。',verdict:pair.kind==='similar'?'supported':'blocked',
        support:pair.kind==='similar'?pair.refs:[],against:[],next:pair.next})
    }
  }
  for(const s of samples){
    const f=j.findings.find(f=>f.target===s.id)
    if(!s.open||!f)continue
    if(s.fault){
      result.push({id:'S'+s.id,title:s.id+' 的参数指令地址与保存现场吻合',
        prediction:'异常记录、保存的 RIP 和唯一模块范围均指向该位置。',
        verdict:f.level==='conflict'?'challenged':f.level==='direct'?'supported':'blocked',
        support:f.level==='direct'?f.refs:[],against:f.level==='conflict'?[s.fault.ref]:[],next:f.next})
      if(f.candidates.length&&!isInPage(s))result.push({id:'V'+s.id,title:s.id+' 的报错点可能使用了更早被破坏的对象',
        prediction:'需要对象来源、生命周期或更早的违规记录才能区分损坏来源。',verdict:'open',support:[],against:[],next:'比较异常现场与调用者的对象来源，补充受控复现。'})
      if(!file.replay&&canFaultDetails(s)){
        const target=accessModule(s),location=s.fault.value
        const refs=unique([s.open.ref,s.fault.ref,target&&s.moduleRefs[target.id]])
        const outside=location.detailed&&location.targetMapping==='missing'&&s.moduleCoverage==='complete'
        result.push({id:'A'+s.id,title:s.id+' 的访问目标落在已加载映像范围内',
          prediction:'用异常记录中的访问地址和完整模块表相交。命中范围不能证明模块拥有该对象。',
          verdict:target?'supported':outside?'challenged':'blocked',support:target?refs:[],against:outside?refs:[],next:f.next})
      }
    } else if(subtype(s)===3&&samples.length===1){
      const wait=handoff(s).status==='linked'?s.waits:undefined
      result.push({id:'Q'+s.id,title:s.id+' 的请求尚未转交下层'+(wait?.value.origin==='manual'?'（人工标注，待复核）':''),prediction:'相同请求的队列记录应显示发送条件仍未满足。',
        verdict:wait?.value.state==='queued'?'supported':wait?.value.state==='forwarded'?'challenged':'blocked',
        support:wait?.value.state==='queued'?[wait.ref]:[],against:wait?.value.state==='forwarded'?[wait.ref]:[],next:f.next})
    }
    if(!file.replay&&subtype(s)===4){
      const linked=linkedThread(s),refs=unique([s.open.ref,...linked?.refs??[]])
      result.push({id:'L'+s.id,title:s.id+' 的 PnP 持锁线程在采样时处于等待态',
        prediction:'第 3 参数对应的线程对象应保留等待态，线程已运行则反驳当前等待，不排除此前等待。',
        verdict:linked?.state===5?'supported':linked?.state===2?'challenged':'blocked',
        support:linked?.state===5?refs:[],against:linked?.state===2?refs:[],next:f.next})
    }
    const hit=otherThreadHit(s)
    if(hit)result.push({id:'T'+s.id,title:s.id+' 的另一线程也保留现场模块的栈帧',
      prediction:'已枚举的另一线程应有独立栈记录，且帧地址唯一落在相同映像。',verdict:'supported',
      support:hit.refs,against:[],next:'复核是否访问同一对象。仅在同一模块内不能证明发生并发冲突。'})
  }
  const allowed=evidenceInScope(file,scope)
  return result.map(h=>({...h,support:h.support.filter(r=>allowed.has(r)),against:h.against.filter(r=>allowed.has(r))}))
}


function threadSummary(file:CaseFile,s:Sample,refs:string[]) {
  const item=s.threads
  const {missing}=threadProgress(file,s)
  const offset=item?.value.threads.length?item.value.nextOffset:0
  const failedPage=offset!==null&&missing.get(offset)
  const pageGap=failedPage?(offset?'后续线程页未能读取，可在“下一页”手动重试。':'线程清单未能读取，可在“调用栈与线程”手动重试。'):''
  if(failedPage)refs.push(failedPage)
  const linked=linkedThread(s)
  if(linked)refs.push(...linked.refs)
  const state=linked?linked.role+'为'+threadLabel(linked.state,linked.waitReason)+'。':''
  if(!item)return s.id+' · '+state+(pageGap||'尚未取得线程清单。')
  const t=item.value
  refs.push(item.ref,...Object.values(s.threadRefs??{}))
  const rows=s.stacks.filter(st=>!['current','exception'].includes(st.value.threadId))
  const observed=new Set(rows.map(row=>row.value.threadId))
  const pending=new Set(t.threads.filter(row=>!row.current&&!observed.has(row.id)).map(row=>row.id))
  const gaps=[...missing].filter(([id])=>typeof id==='string'&&pending.has(id))
  refs.push(...gaps.map(([,ref])=>ref))
  const stackGap=gaps.length?' '+gaps.length+' 个线程未取得可读栈，已跳过自动复读，可在对应行点“取栈”手动重试。':''
  const remaining=pending.size-gaps.length
  const more=remaining>0?' 还有 '+remaining+' 个已枚举线程可继续取栈。':''
  const paths=rows.map(st=>{
    refs.push(st.ref)
    const modules=unique(st.value.frames.filter(f=>f.mapping==='unique'&&f.module&&!isSystemPath(f.module)).map(f=>f.module))
    return st.value.threadId+' '+(modules.length?'栈中出现 '+modules.join('、'):'没有可识别的额外模块')+(st.value.truncated||st.value.frames.length<2?'（栈未完整展开）':'')
  })
  const coverage=t.scope==='current_only'?'只覆盖当前线程':t.scope==='known_only'?'只覆盖已知线程':t.scope==='unavailable'?'列表不可用':'已枚举 '+t.threads.length+' 条'+(t.nextOffset!==null?'，尚有后续页':'')
  return s.id+' · '+state+coverage+'。'+pageGap+
    (paths.length?paths.slice(-4).join('，')+'。':'未取得其他线程栈，无法排除并发路径。')+stackGap+more
}
function victimAnswer(file:CaseFile,s:Sample,f:Finding,turn:Turn,refs:string[]) {
  const lead=f.candidates.find(c=>c.role!=='observer')??f.candidates[0]
  refs.push(...f.refs)
  const parts=[s.id+' · ']
  if(!s.open||s.status==='failed'||s.status==='cancelled')parts.push('本次现场调查没有完成，暂时无法判断。')
  else if(!lead)parts.push('没有可指名的模块证据，无法区分损坏来源和受影响方。')
  else {
    refs.push(...lead.refs)
    parts.push(lead.name+' 可能只是受影响方。'+lead.reason)
    if(lead.role==='possibleVictim'||f.level==='conflict') {
      parts.push('先核对停止参数、异常记录与保存的指令地址。冲突本身不能证明存在更早的破坏。')
    }else if(isInPage(s)){
      const check=pageCheck(s)!
      parts.push(check.text+ioLimit+check.next)
    }else if(subtype(s)===3){
      parts.push(lead.against+'核对同一请求的下发与完成记录。若已交给下层，就要继续追查下层操作与完成回调。')
    }else if(subtype(s)===4){
      parts.push('先确认持有 PnP 锁的线程在等什么。仅凭栈帧无法确定谁造成了等待。')
    }else if(s.fault){
      parts.push('上游可能传入了已经损坏的对象。复现时对照同一对象进入本层前后的写入和释放记录，查明首次异常发生在哪一步。')
    }else parts.push(lead.against+lead.next)
  }
  if(turn.steps.some(st=>st.sample===s.id&&['threads','stack'].includes(st.action?.op??''))) {
    parts.push('\n'+threadSummary(file,s,refs))
  }
  return parts.join('')
}

function releaseAnswer(file:CaseFile,turn:Turn,refs:string[]) {
  const versions=(text:string)=>[...text.matchAll(/(?:^|[^\w.])v?(\d+(?:\.\d+){1,5})(?![\w.])/gi)].map(m=>m[1]!)
  const wanted=versions(turn.goal)
  const records=new Map(file.evidence.map(e=>[e.id,e]))
  const selected=inScope(file,turn.scope).map(s=>s.id)
  const relevant=file.experiments.filter(x=>(x.target==='all'?turn.scope==='all':selected.includes(x.target))&&
    (!wanted.length||versions(x.build).some(v=>wanted.includes(v))))
  const trials=relevant.filter(x=>{
    const e=records.get(x.ref)
    return e?.source==='manual'&&e.op==='experiment'&&e.target===x.target&&e.coverage==='complete'
  })
  const text:string[]=[]
  if(!trials.length) {
    text.push('目前无法判断。'+(wanted.length?'没有与指定版本对应的可核验复测记录。':
      turn.scope==='all'?'本案没有可核验的复测记录。':'没有单独关联到'+scopeLabel(turn.scope)+' 的可核验复测记录。'))
  }else{
    const builds=unique(trials.map(x=>x.build))
    if(builds.length>1)text.push('记录涉及多个构建，不能按录入先后指定哪个是新版本。请按构建号分别核对。')
    else {
      const crashed=trials.some(x=>x.outcome==='crash')
      const passed=trials.some(x=>x.outcome==='pass')
      const result=crashed?'仍观察到蓝屏，尚不能确认与原故障属于同一机制。':
        passed?'在有结果且到达目标路径的复测中未观察到蓝屏，尚不能确认已经修复。':
          '没有可用于验证原故障的有效结果，无法判断问题是否仍在。'
      text.push('按人工复测记录，'+builds[0]+' '+result)
      if(crashed&&passed)text.push('同一构建也有未复现记录，需逐项对齐场景与设备。')
    }
    for(const x of trials)refs.push(x.ref)
    const outcomes={pass:'未观察到蓝屏',crash:'观察到蓝屏',notReached:'未到达目标路径',missing:'结果未保存'}
    if(trials.length>8)text.push('共 '+trials.length+' 条人工记录，以下展示最近录入的 8 条。')
    text.push(trials.slice(-8).map(x=>[x.target==='all'?'全案':x.target,x.build,x.scene,x.runs+' 次',outcomes[x.outcome],x.ref].join(' · ')).join('\n'))
  }
  if(trials.length<relevant.length)text.push('有复测条目缺少可核验的原始记录，已排除。')
  text.push('按相同设备、触发条件与原故障路径复测，分别记录执行次数和蓝屏次数。不能把复测次数当作蓝屏次数。')
  return text
}

/** 一次重载可能产生多条记录。只比较本样本本代的实际重载及其明确替代的上一代依据。 */
function symbolChanges(file:CaseFile,s:Sample,refs:string[],names?:string[]) {
  const selected=names?s.symbols.filter(x=>{
    const m=resolveModule(s,x.moduleId)
    return m&&names.includes(moduleKey(m.name))&&s.modules.filter(v=>v.loaded&&moduleKey(v.name)===moduleKey(m.name)).length===1
  }):s.symbols
  const latest=selected.at(-1)
  const records=uniqueEvidence(file)
  const verification=latest&&records.get(latest.ref)
  if(verification&&verification.target===s.id&&verification.epoch===s.epoch&&
    verification.source==='symbols'&&verification.op==='verify'){
    refs.push(verification.id)
    return s.id+' · '+(verification.coverage==='complete'?'最近的候选 PDB 通过了文件核验，但还没有对应的重载记录。':
      '最近的候选 PDB 未通过文件核验，未据此重载。')+'不能据此认定已加载新符号。'
  }
  for(const [id,e] of records)if(e.target!==s.id||e.source!=='dbgeng')records.delete(id)
  const checks=selected.filter(x=>{
    const e=records.get(x.ref)
    return e?.op==='reload'&&e.epoch===s.epoch
  })
  if(!checks.length)return s.id+' · 当前环境没有可对照的符号重载记录，无法判断补符号前后的变化。'
  const changes:string[]=[]
  let previousEpoch:number|undefined
  for(const {ref,before,after,moduleId} of checks.slice(0,8)){
    const row=records.get(ref)!
    const old=records.get(row.replaces??'')
    const name=before?.name??after?.name??moduleId
    refs.push(ref)
    if(!after||after.id!==moduleId||!['complete','partial'].includes(row.coverage)){
      changes.push(name+' 重载未成功，不能采用新状态。')
    }else if(!old||old.epoch!==s.epoch-1||!moduleRecordOps.includes(old.op)||
      !['complete','partial'].includes(old.coverage)||before?.id!==moduleId||before.name.toLowerCase()!==after.name.toLowerCase()||
      before.base!==after.base||before.size!==after.size||before.timestamp!==after.timestamp||before.checksum!==after.checksum){
      changes.push(name+' 本次为'+symbolNames[after.symbolState]+'，缺少可核验的前次依据。')
    }else{
      previousEpoch=old.epoch
      refs.push(old.id)
      const prior=symbolNames[before.symbolState],next=symbolNames[after.symbolState]
      const state=prior===next?'仍为'+next:'由'+prior+'变为'+next
      const types=after.symbolState==='matched'?(after.hasTypes?
        (before.hasTypes&&before.symbolState==='matched'?'，仍有类型信息':'，现在有类型信息'):'，类型信息仍待核实'):''
      changes.push(name+' '+state+types+'。')
    }
  }
  if(checks.length>8)changes.push('仅列出前 8 项，共 '+checks.length+' 项。')
  if(s.status==='cancelled'||s.status==='failed')changes.push('本轮现场复核没有完成，暂缓比较判断。')
  else if(previousEpoch!==undefined&&!names){
    const history=file.judgments.flatMap(j=>j.findings.filter(f=>f.target===s.id))
    const before=history.findLast(f=>f.refs.some(id=>{
      const e=records.get(id)
      return e?.op==='open'&&e.epoch===previousEpoch
    }))
    const after=history.find(f=>s.open&&f.refs.includes(s.open.ref))
    if(before&&after&&before.code===after.code) {
      refs.push(...before.refs,...after.refs)
      const describe=(f:Finding)=>{
        const first=f.candidates[0]
        return strengthNames[f.level]+'，'+(first?'首条线索是 '+first.name+'（'+roleNames[first.role]+'）':'没有候选模块')
      }
      const old=describe(before),now=describe(after)
      changes.push(old===now?'重载前后的证据等级和首条线索未变。'+now+'。':'重载前'+old+'。重载后'+now+'。')
      if(before.location!==after.location)changes.push('现场位置的显示从「'+(before.location||'未知')+'」变为「'+(after.location||'未知')+'」。')
    }else changes.push('缺少可对照的前后现场判断。')
  }
  return s.id+' · '+changes.join('')
}
function targetAnswer(file:CaseFile,s:Sample,refs:string[]){
  const records=currentObservations(file,s)
  if(!s.open||s.symbolSnapshot||records.get(s.open.ref)?.op!=='open'||['failed','cancelled','opening'].includes(s.status))return '本次现场读取未完成，暂时无法核对访问目标。'
  refs.push(s.open.ref)
  if(!exceptionFamily(s.open.value.code))return '该停止码不适用当前 0x7E 访问目标检查。'
  if(!s.fault||!['fault','faultDetails'].includes(records.get(s.fault.ref)?.op??''))return '缺少有效的异常记录，无法核实访问目标。'
  refs.push(s.fault.ref)
  const f=s.fault.value
  if(f.exceptionRecord==='mismatch'||f.contextIP==='mismatch')return '异常记录或上下文与停止参数冲突，暂不采用访问目标。'
  const io=pageCheck(s)
  if(io&&!io.result){
    const failed=failedPageAttempt(file,s)
    if(failed){
      refs.push(failed.id)
      return '下层 I/O 状态未能核实，追加读取失败。请查阅失败记录及转储覆盖范围。'
    }
    return io.text+io.next
  }
  if(!canFaultDetails(s))return '当前记录未能核实访问违规的指令和操作数，不能推断目标。'
  if(!f.detailed)return '尚未取得可核验的访问目标细项。请核对异常记录及转储覆盖情况。'
  const target=accessModule(s)
  const moduleRef=target&&s.moduleRefs[target.id]
  const mapped=target&&moduleRef&&moduleRecordOps.includes(records.get(moduleRef)?.op??'')
  const access=({read:'读取',write:'写入',execute:'执行'} as const)[f.access!]
  const where=mapped?'落在 '+target.name+' 的已加载映像范围内':
    f.targetClass==='zero'?'为零地址':f.targetClass==='low'?'为低地址':'没有可核实的唯一映像归属'
  if(mapped)refs.push(moduleRef)
  const coverage=f.targetPage==='unavailable'?'目标处的一个字节不可读，不能推断崩溃时的访问权限。':
    f.targetPage==='captured'?'目标处可读到一个字节，不能证明整个对象有效。':'没有目标字节的读取结果。'
  return (io?io.text+io.next:'')+access+'目标'+where+'。'+coverage
}
export function interpret(file:CaseFile,turn:Turn):{answer:string;refs:string[];positionGap?:Turn['positionGap']} {
  let positionGap:Turn['positionGap']
  const goal=intent(turn.goal)
  const j=current(file)
  if(!j)return {answer:'没有初查记录，无法回答。',refs:[]}
  const raw=inScope(file,turn.scope)
  const frames=frameQuestion(turn.goal)
  if(frames?.direct)return frameAnswer(file,raw,frames,turn)
  const samples=raw.map(s=>observationView(file,s))
  const rows=j.findings.filter(f=>samples.some(s=>s.id===f.target))
  const refs:string[]=[]
  const text:string[]=[]
  const linked=goal==='compare'||goal==='disprove'||goal==='deeper'
  const named=localFocus(file,turn.scope,turn.goal,turn.startVersion)
  const peer=peerQuestion(turn.goal)
  if(named){
    const review=namedReview(file,samples,named)
    text.push(...review.lines)
    refs.push(...review.refs)
    if(turn.method==='model'&&turn.calls&&file.grant?.fields.question===false)
      text.push('点名对象由本机核对。模型收到了问题类型和获准的现场信息，没有收到本轮问题原文。')
    else if(named.inherited&&named.keys.length===1&&turn.method==='model'&&turn.calls&&file.grant?.fields.question)
      text.push('本机沿用先前点名的对象，模型没有收到上轮问题或该指代对应的模块标记。如需让模型了解对象，请在本轮明确点名并核对预览。')
    if(named.keys.length&&targetQuestion(goal,named.clean)){
      for(const s of samples)text.push(s.id+' · '+targetAnswer(file,s,refs))
    }
    if(named.keys.length&&goal==='symbols'&&/变|前后|补.{0,6}后|重载|重新加载|差异|更新|改善|changed?|reload/i.test(named.clean)){
      for(const s of samples)if(!s.symbolSnapshot)text.push(symbolChanges(file,s,refs,named.keys))
    }
    if(named.keys.length&&goal==='release')text.push('以下是样本范围内的复测，仍需单独核对点名模块的构建。',...releaseAnswer(file,turn,refs))
  }else if(peer){
    const result=findPeer(file,raw,peer.id)
    text.push(...result.lines)
    refs.push(...result.refs)
    positionGap=result.gap
    if(turn.method==='model'&&turn.calls&&file.grant?.fields.question===false)
      text.push('对照建议由本机按指定起点核验。模型仅获问题类型，未收到问题原文和指定起点。')
  }else if(targetQuestion(goal,turn.goal)){
    for(const s of samples)text.push(s.id+' · '+targetAnswer(file,s,refs))
    if(samples.some(isInPage)){
      for(const p of pairsInScope(file,turn.scope)){
        if(![p.left,p.right].every(id=>samples.some(s=>s.id===id&&isInPage(s))))continue
        text.push(p.left+' / '+p.right+' · '+p.reason)
        refs.push(...p.refs)
      }
      text.push(ioLimit)
    }else text.push('访问目标与执行指令的位置要分开看。地址落入某一映像不能证明对象来源或损坏责任。')
  }else if(goal==='choose'){
    const first=prioritize(file,turn.scope,goal).find(s=>s.open)
    if(first){
      refs.push(first.open!.ref,...j.findings.find(f=>f.target===first.id)!.refs)
      text.push('优先检查 '+first.id+'。'+(first.fault?.value.contextIP==='mismatch'?'它保存了互相冲突的指令地址，先核实这项矛盾。':first.power?.value.layers.length?'已有可寻址的请求与设备路径，继续核对同一请求的交接区间。':'可先从现有故障地址和栈帧入手。')+'这是取证顺序，不代表责任大小。')
    }
  }else if(goal==='release') {
    text.push(...releaseAnswer(file,turn,refs))
  }else if((goal==='disprove'||goal==='threads')&&/受害|提前破坏|victim/i.test(turn.goal)){
    for(const f of rows)text.push(victimAnswer(file,samples.find(s=>s.id===f.target)!,f,turn,refs))
  }else if(goal==='threads') {
    for(const s of samples)text.push(threadSummary(file,s,refs))
    if(samples.some(s=>s.stacks.some(st=>!['current','exception'].includes(st.value.threadId))))text.push('非当前线程的栈是并发线索。还要核实它与同一请求或对象的绑定。')
  }else if(goal==='symbols'){
    const compare=/变|前后|补.{0,6}后|重载|重新加载|差异|更新|改善|changed?|reload/i.test(turn.goal)
    for(const s of samples){
      if(s.symbolSnapshot){
        text.push(s.id+' · 已撤回符号目录授权，上次核查仅供历史对照。重新加载后再确认当前符号。')
        refs.push(s.symbolSnapshot.ref)
        continue
      }
      if(compare)text.push(symbolChanges(file,s,refs))
      const valid=currentObservations(file,s)
      const ids=unique([s.fault?.value.moduleId,...s.power?.value.layers.map(l=>l.moduleId)??[],
        rows.find(f=>f.target===s.id)?.candidates[0]?.moduleId,s.symbols.at(-1)?.moduleId,
        s.modules.find(m=>m.loaded&&/^(nt|ntoskrnl|ntkrnlmp)$/.test(folded(m.name)))?.id])
      const status=ids.map(id=>resolveModule(s,id)).filter(m=>!!m).flatMap(m=>{
        const ref=s.moduleRefs[m.id]
        if(!ref||!moduleRecordOps.includes(valid.get(ref)?.op??''))return []
        refs.push(ref)
        return [m.name+' · '+symbolNames[m.symbolState]+(m.symbolState==='matched'&&m.hasTypes?'，有类型信息':'')]
      })
      const probes=s.lookups.filter(e=>valid.get(e.ref)?.op==='lookup').slice(-4).map(e=>{refs.push(e.ref);return [e.value.name,e.value.field].filter(Boolean).join('.')})
      text.push(s.id+' · '+(status.join('，')||'没有可核实的关键模块')+(probes.length?'。已核实 '+probes.join('、'):''))
    }
    text.push(compare?'符号匹配有助于解释现场，不能单独证明责任，也无法恢复转储未保存的页面。':
      '私有 PDB 可改善名称、类型和栈的解释。补符号后应重验受影响的记录，已丢失的运行时对象页仍需重新采集。')
  }else if(goal==='handoff') {
    for(const f of rows){refs.push(...f.refs);text.push(f.target+' · '+(f.gaps.slice(0,2).join('。')||'需补充独立复现和修复验证')+'。'+f.next)}
    text.push('交接时附同批次配置、最短复现步骤和失败前后的版本对照。摘要与离线证据可从导出菜单取得。')
  }else if(samples.length>1&&linked) {
    const pairs=pairsInScope(file,turn.scope).sort((a,b)=>Number(a.kind==='unknown')-Number(b.kind==='unknown'))
    if(pairs.length===0)text.push('尚未完成第二个样本的初查。')
    for(const p of pairs){
      text.push(p.left+' / '+p.right+' · '+pairNames[p.kind]+'。'+p.reason)
      refs.push(...p.refs)
    }
    if(pairs.length)text.push('下一步建议'+pairs[0]!.next)
  }else if(goal==='other'&&turn.method==='local') {
    text.push('本地规则无法可靠理解这项请求。可指定调查方向，例如“复查其他线程”“核实符号”“比较共同机制”，或选择已授权的模型。')
  } else {
    if(goal==='compare')text.push('需要至少两份样本才能比较，以下是单份现场可支持的判断。')
    for(const f of rows){
      const lead=f.candidates[0]
      refs.push(...f.refs)
      const s=samples.find(t=>t.id===f.target)!
      if(diagnostic(s.open?.value.code)&&goal!=='participants'){
        text.push(f.target+' · '+f.name+'。'+f.summary+' '+f.next)
      }else if(goal==='participants'){
        const more=f.candidates.filter(c=>c.role!=='observer').slice(0,5)
        for(const c of more)refs.push(...c.refs)
        text.push(f.target+' · '+(more.map(c=>c.name+' '+c.reason).join(' ')||'缺少可点名的额外参与模块。'))
      }else {
        if(lead)refs.push(...lead.refs)
        const assessment=lead?lead.name+' · '+lead.reason+' '+lead.against:'尚不能可靠指名一个责任驱动。'
        text.push(f.target+' · '+f.summary+' '+assessment)
        if(['deeper','disprove'].includes(goal))text.push(f.next)
      }
      if(turn.steps.some(st=>st.sample===s.id&&st.action?.op==='threads'))text.push(threadSummary(file,s,refs))
    }
  }
  const allowed=evidenceInScope(file,turn.scope)
  return {positionGap,answer:text.join('\n\n'),refs:unique([...refs,...turn.steps.filter(st=>st.source!=='model').flatMap(st=>st.refs)]).filter(r=>allowed.has(r))}
}
export function choiceName(action:Action) {
  return [action.sample,actionNames[action.op],action.threadId??action.name??action.moduleId,action.field].filter(Boolean).join(' · ')
}
