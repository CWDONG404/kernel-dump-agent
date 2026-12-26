import {
  actionNames,current,pairNames,symbolNames,unique,
  type Action,type CaseFile,type Hypothesis,type Sample,type Scope,type Turn
} from '../../shared/v2/case'
import { actionKey } from './collector'
import { compareHandoff, handoff } from '../../shared/v2/handoff'
import { exceptionFamily,folded,isSystemPath,resolveModule,subtype } from './judgment'

export type Goal='compare'|'disprove'|'deeper'|'threads'|'symbols'|'release'|'handoff'|'explain'|'choose'|'participants'|'other'
export const goals:Record<Goal,string>={
  compare:'比较共同故障机制',disprove:'寻找反例',deeper:'追加调查',threads:'复查相关线程',symbols:'评估符号与证据覆盖',
  release:'核对新版本和复测',handoff:'评估研发交接缺口',explain:'解释现有判断',choose:'选择最有信息量的样本',
  participants:'梳理其他参与路径',other:'分析用户问题'
}
export function intent(text:string):Goal {
  const patterns:[RegExp,Goal][]=[
    [/其他线程|线程|thread|并发|锁主|持锁|锁等待|工作队列/i,'threads'],
    [/反例|反证|推翻|排除|受害|质疑|提前破坏|反驳|证伪|相反|disprove|refut|victim|counterexam/i,'disprove'],
    [/符号|pdb|symbol|类型|字段|私有/i,'symbols'],
    [/修复|回退|回滚|复测|新版本|升级|还存在|retest|rollback|regress/i,'release'],
    [/最值得|优先分析|先查|先看|哪(一|个)份|哪个样本|which (dump|sample)/i,'choose'],
    [/合并|共同|同一|相同|重复|相似|对比|比较|差异|关联|异同|几次|两次|合查|分查|compare|same|different|duplicate/i,'compare'],
    [/交接|复现|还缺|提交|缺陷单|研发|下一轮|复测方案|工单|报告|handoff/i,'handoff'],
    [/其他驱动|别的驱动|还有谁|哪些模块|上下游|哪些驱动|参与|other driver/i,'participants'],
    [/继续|补查|深挖|深入|调查|再查|检查|队列|交接记录|investigate|dig|deeper|follow.up/i,'deeper'],
    [/为什么|怎么|哪|嫌疑|分析|原因|结论|依据|解释|什么|why|what|explain/i,'explain']
  ]
  return patterns.find(([pat])=>pat.test(text))?.[1]??'other'
}
export const inScope=(file:CaseFile,scope:Scope)=>file.samples.filter(s=>scope==='all'||s.id===scope)
export function prioritize(file:CaseFile,scope:Scope,goal:Goal) {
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

export interface Option {action:Action; purpose:string; group:'交接'|'线程'|'路径'|'类型'|'版本'}
export function options(file:CaseFile,scope:Scope,query:string):Option[]{
  const list:Option[]=[]
  const goal=intent(query)
  for(const s of prioritize(file,scope,goal)) {
    const {id:sample}=s
    if(!s.open||s.status==='failed'||s.status==='cancelled')continue
    const add=(group:Option['group'],params:Omit<Action,'sample'>,purpose:string)=>{
      const action:Action={sample,...params}
      if(!s.actions[actionKey(action)])list.push({action,purpose,group})
    }
    if(file.replay&&s.power?.value.irp&&!s.waits) {
      const peer=inScope(file,scope).find(t=>t!==s&&t.waits&&t.waits.value.state!=='unknown')
      add('交接',{op:'wait'},peer?'用本机请求验证 '+peer.id+' 的交接解释在此处是否成立':'区分请求尚未发送与已向下交接，先查覆盖充分的快照')
    }
    if(!s.threads)add('线程',{op:'threads'},'检查是否保留可补查的请求相关线程')
    else if(s.threads.value.nextOffset!==null)add('线程',{op:'threads',offset:s.threads.value.nextOffset},'读取尚未覆盖的线程，避免把第一页当作完整清单')
    // 先排除已覆盖或已失败的动作，再截取候选窗口。否则前 12 个缺页线程会永久遮住后续线程。
    const seenStacks=new Set(s.stacks.map(st=>st.value.threadId))
    const threads=s.threads?.value.threads.filter(t=>!t.current&&!seenStacks.has(t.id)&&
      !s.actions[actionKey({sample,op:'stack',threadId:t.id})])??[]
    const related=(id:string)=>s.power?.value.threadId===id||s.waits?.value.thread===id
    for(const t of threads.sort((x,y)=>Number(related(y.id))-Number(related(x.id))||Number(y.state===5)-Number(x.state===5)).slice(0,12)) {
      add('路径',{op:'stack',threadId:t.id},related(t.id)?'交叉核对记录指向的等待线程':'检查其他线程是否涉及相同模块，单独保留栈的来源')
    }
    const nt=s.modules.find(m=>m.loaded&&/^(nt|ntoskrnl|ntkrnlmp)$/i.test(folded(m.name)))
    if(!file.replay&&nt){
      const checks=subtype(s)===3?[['_IRP','Tail'],['_IO_STACK_LOCATION','DeviceObject'],['_DEVICE_OBJECT','DriverObject']]:
        subtype(s)===4?[['_ETHREAD','Tcb'],['_KTHREAD','WaitReason']]:exceptionFamily(s.open.value.code)?[['_EXCEPTION_RECORD','ExceptionAddress'],['_CONTEXT','Rip']]:[['_KTHREAD','WaitReason']]
      for(const [name,field] of checks)add('类型',{op:'lookup',moduleId:nt.id,kind:'field',name,field},'实测 '+name+'.'+field+' 是否可解析，区分类型缺失与对象页缺失')
    }
    const ids=unique([s.fault?.value.moduleId,...(s.power?.value.layers.map(l=>l.moduleId)??[]),...s.stacks.flatMap(st=>st.value.frames.map(f=>f.moduleId)),nt?.id])
    const modules=s.modules.filter(m=>m.loaded&&(ids.includes(m.id)||query.toLowerCase().includes(m.name.toLowerCase()))&&
      !s.actions[actionKey({sample,op:'module',moduleId:m.id})])
    for(const m of modules.sort((a,b)=>Number(isSystemPath(a.name))-Number(isSystemPath(b.name))).slice(0,8)) {
      add('版本',{op:'module',moduleId:m.id},'核对参与模块的版本与符号身份，避免仅按同名归组')
    }
  }
  return list
}

/** 无模型时只做明确可解释的调查规则。每次新读后根据已知事实重建选项。 */
export function nextLocal(file:CaseFile,turn:Turn):Option|undefined {
  const goal=intent(turn.goal)
  if(!['disprove','threads','deeper','compare','symbols','participants'].includes(goal))return
  const selected=inScope(file,turn.scope)
  const attempted=new Set(turn.steps.flatMap(st=>st.action?[actionKey(st.action)+'@'+st.action.sample]:[]))
  const candidates=options(file,turn.scope,turn.goal).filter(o=>{
    if(attempted.has(actionKey(o.action)+'@'+o.action.sample))return false
    const s=selected.find(s=>s.id===o.action.sample)!
    // 本地规则对完全重复的文件只补查一次，显式指定单个样本时仍可查询。
    return !selected.some(t=>t.file.sha256&&s.file.sha256===t.file.sha256&&t.id<s.id)
  })
  const first=(group:Option['group'])=>candidates.find(o=>o.group===group)
  if(goal==='symbols'){
    if(file.replay||!/(检查|实测|核查|核实|补查|验证|check|probe)/i.test(turn.goal))return
    if(turn.actions>=Math.min(6,selected.length*2))return
    return first('类型')??first('版本')
  }
  if(goal==='threads'||goal==='participants'){
    // 先给每个样本枚举机会，再读取等待线程。翻页也消耗预算。
    return candidates.find(o=>o.group==='线程'&&!o.action.offset)??first('路径')??first('线程')??(goal==='participants'?first('版本'):undefined)
  }
  if(first('交接'))return first('交接')
  if(file.replay&&goal==='compare')return
  if(file.replay&&goal==='disprove'&&selected.every(s=>s.waits)){
    if(turn.steps.some(st=>st.action?.op==='wait'))return
  }
  const need=selected.some(s=>s.open&&!s.waits)
  if(!need&&goal==='compare')return
  if(goal==='compare'&&selected.length<2)return
  if(goal==='compare'&&selected.length>1&&selected.every(s=>s.file.sha256&&s.file.sha256===selected[0]!.file.sha256))return
  return candidates.find(o=>o.group==='线程'&&!o.action.offset)??first('路径')??first('线程')??
    candidates.find(o=>o.group==='类型'&&!turn.steps.some(st=>st.action?.op==='lookup'&&st.sample===o.action.sample))??
    candidates.find(o=>o.group==='版本'&&!turn.steps.some(st=>st.action?.op==='module'&&st.sample===o.action.sample))
}
export function hypotheses(file:CaseFile,scope:Scope):Hypothesis[] {
  const result:Hypothesis[]=[]
  const j=current(file)
  if(!j)return []
  if(scope==='all')for(const pair of j.pairs) {
    if(pair.kind==='duplicate')continue
    const a=file.samples.find(s=>s.id===pair.left)!,b=file.samples.find(s=>s.id===pair.right)!
    if(subtype(a)===3&&subtype(b)===3) {
      const comparison=compareHandoff(a,b)
      const aligned=comparison.comparable&&pair.kind!=='unknown'
      const positive=aligned?unique([a,b].map(s=>s.waits?.value.state==='queued'?s.waits.ref:null)):[]
      const negative=aligned?unique([a,b].map(s=>s.waits?.value.state==='forwarded'?s.waits.ref:null)):[]
      result.push({id:'P'+a.id+b.id,title:a.id+' 与 '+b.id+' 都停在同一层的发送前队列'+(comparison.manual?'（人工标注，待复核）':''),
        prediction:'两台机器都应在同一阶段保留未交接的请求和未满足的依赖。',
        verdict:!aligned?'blocked':negative.length?'challenged':pair.kind==='joint'?'supported':'open',
        support:positive,against:negative,next:pair.next})
    } else {
      result.push({id:'P'+a.id+b.id,title:a.id+' 与 '+b.id+' 的故障位置可以对齐',
        prediction:'归一化后模块映像、偏移和异常条件应相符。',verdict:pair.kind==='similar'?'supported':'blocked',
        support:pair.kind==='similar'?pair.refs:[],against:[],next:pair.next})
    }
  }
  for(const s of inScope(file,scope)){
    const f=j.findings.find(f=>f.target===s.id)
    if(!s.open||!f)continue
    if(s.fault){
      result.push({id:'S'+s.id,title:s.id+' 的参数指令地址与保存现场吻合',
        prediction:'异常记录、保存的 RIP 和唯一模块范围均指向该位置。',
        verdict:f.level==='conflict'?'challenged':f.level==='direct'?'supported':'blocked',
        support:f.level==='direct'?f.refs:[],against:f.level==='conflict'?[s.fault.ref]:[],next:f.next})
      if(f.candidates.length)result.push({id:'V'+s.id,title:s.id+' 的报错点可能使用了更早被破坏的对象',
        prediction:'需要对象来源、生命周期或更早的违规记录才能区分损坏来源。',verdict:'open',support:[],against:[],next:'比较异常现场与调用者的对象来源，补充受控复现。'})
    } else if(subtype(s)===3&&(scope!=='all'||file.samples.length===1)){
      const wait=handoff(s).status==='linked'?s.waits:undefined
      result.push({id:'Q'+s.id,title:s.id+' 的请求尚未转交下层'+(wait?.value.origin==='manual'?'（人工标注，待复核）':''),prediction:'相同请求的队列记录应显示发送条件仍未满足。',
        verdict:wait?.value.state==='queued'?'supported':wait?.value.state==='forwarded'?'challenged':'blocked',
        support:wait?.value.state==='queued'?[wait.ref]:[],against:wait?.value.state==='forwarded'?[wait.ref]:[],next:f.next})
    }
  }
  return result
}


function threadSummary(s:Sample,refs:string[]) {
  const item=s.threads
  if(!item)return s.id+' · 尚未取得线程清单。'
  const t=item.value
  refs.push(item.ref,...Object.values(s.threadRefs??{}))
  const rows=s.stacks.filter(st=>!['current','exception'].includes(st.value.threadId))
  const paths=rows.map(st=>{
    refs.push(st.ref)
    const modules=unique(st.value.frames.filter(f=>f.mapping==='unique'&&f.module&&!isSystemPath(f.module)).map(f=>f.module))
    return st.value.threadId+' '+(modules.length?'栈中出现 '+modules.join('、'):'没有可识别的额外模块')+(st.value.truncated||st.value.frames.length<2?'（栈未完整展开）':'')
  })
  const coverage=t.scope==='current_only'?'只覆盖当前线程':t.scope==='known_only'?'只覆盖已知线程':t.scope==='unavailable'?'列表不可用':'已枚举 '+t.threads.length+' 条'+(t.nextOffset!==null?'，尚有后续页':'')
  return s.id+' · '+coverage+(paths.length?'。'+paths.slice(-4).join('，'):'。未取得其他线程栈，无法排除并发路径。')
}
export function interpret(file:CaseFile,turn:Turn) {
  const goal=intent(turn.goal)
  const j=current(file)
  if(!j)return {answer:'没有初查记录，无法回答。',refs:[]}
  const samples=inScope(file,turn.scope)
  const rows=j.findings.filter(f=>samples.some(s=>s.id===f.target))
  const refs:string[]=[]
  const text:string[]=[]
  const linked=goal==='compare'||goal==='disprove'||goal==='deeper'
  if(goal==='choose'){
    const first=prioritize(file,turn.scope,goal).find(s=>s.open)
    if(first){
      refs.push(first.open!.ref,...j.findings.find(f=>f.target===first.id)!.refs)
      text.push('优先检查 '+first.id+'。'+(first.fault?.value.contextIP==='mismatch'?'它保存了互相冲突的指令地址，先核实这项矛盾。':first.power?.value.layers.length?'已有可寻址的请求与设备路径，继续核对同一请求的交接区间。':'可先从现有故障地址和栈帧入手。')+'这是取证顺序，不代表责任大小。')
    }
  }else if(goal==='release') {
    for(const x of file.experiments.filter(x=>x.target==='all'||turn.scope==='all'||x.target===turn.scope)){
      refs.push(x.ref)
      const result={pass:'未观察到蓝屏',crash:'观察到蓝屏',notReached:'没有到达目标路径',missing:'结果未保存'}[x.outcome]
      text.push(x.build+' · '+x.scene+' · '+x.runs+' 次 · '+result)
    }
    if(!text.length)text.push('本案没有同条件复测记录。')
    text.push('只有崩溃样本无法判断发生率。对齐驱动版本、设备、触发条件与暴露次数，并覆盖原先的失败路径。没有再现不能单独证明已经修复。')
  }else if(goal==='threads') {
    for(const s of samples)text.push(threadSummary(s,refs))
    if(samples.some(s=>s.stacks.some(st=>!['current','exception'].includes(st.value.threadId))))text.push('非当前线程的栈是并发线索。还要核实它与同一请求或对象的绑定。')
  }else if(goal==='symbols'){
    for(const s of samples){
      const ids=unique([s.fault?.value.moduleId,...s.power?.value.layers.map(l=>l.moduleId)??[],s.modules.find(m=>m.loaded&&/^(nt|ntoskrnl|ntkrnlmp)$/.test(folded(m.name)))?.id])
      const status=ids.map(id=>resolveModule(s,id)).filter(m=>!!m).map(m=>{
        if(s.moduleRefs[m.id])refs.push(s.moduleRefs[m.id]!)
        return m.name+' · '+symbolNames[m.symbolState]+(m.hasTypes?'，有类型信息':'')
      })
      const probes=s.lookups.slice(-4).map(e=>{refs.push(e.ref);return [e.value.name,e.value.field].filter(Boolean).join('.')})
      text.push(s.id+' · '+(status.join('，')||'没有可核实的关键模块')+(probes.length?'。已核实 '+probes.join('、'):''))
    }
    text.push('私有 PDB 可改善名称、类型和栈的解释。补符号后应重验受影响的记录，已丢失的运行时对象页仍需重新采集。')
  }else if(goal==='handoff') {
    for(const f of rows){refs.push(...f.refs);text.push(f.target+' · '+(f.gaps.slice(0,2).join('。')||'需补充独立复现和修复验证')+'。'+f.next)}
    text.push('交接时附同批次配置、最短复现步骤和失败前后的版本对照。摘要与离线证据可从导出菜单取得。')
  }else if(samples.length>1&&linked) {
    const pairs=[...j.pairs].sort((a,b)=>Number(a.kind==='unknown')-Number(b.kind==='unknown'))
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
      const named=f.candidates.find(c=>turn.goal.toLowerCase().includes(c.name.toLowerCase()))
      const lead=named??f.candidates[0]
      refs.push(...f.refs)
      const s=samples.find(t=>t.id===f.target)!
      if(goal==='participants'){
        const more=f.candidates.filter(c=>c.role!=='observer').slice(0,5)
        for(const c of more)refs.push(...c.refs)
        text.push(f.target+' · '+(more.map(c=>c.name+' '+c.reason).join(' ')||'缺少可点名的额外参与模块。'))
      }else {
        if(lead)refs.push(...lead.refs)
        const assessment=lead?lead.name+' · '+lead.reason+' '+lead.against:'尚不能可靠指名一个责任驱动。'
        text.push(f.target+' · '+f.summary+' '+assessment)
        if(['deeper','disprove'].includes(goal))text.push(f.next)
      }
      if(turn.steps.some(st=>st.sample===s.id&&st.action?.op==='threads'))text.push(threadSummary(s,refs))
    }
  }
  return {answer:text.join('\n\n'),refs:unique([...refs,...turn.steps.filter(st=>st.source!=='model').flatMap(st=>st.refs)])}
}
export function choiceName(action:Action) {
  return [action.sample,actionNames[action.op],action.threadId??action.name??action.moduleId,action.field].filter(Boolean).join(' · ')
}
