import { BUGCHECK_NAMES } from '../../shared/bugcheck'
import { ioLimit, pageCheck, pageFailure } from '../../shared/v2/inpage'
import { diagnostic } from '../../shared/v2/live'
import { observationView } from '../../shared/v2/module-record'
import { framePosition } from '../../shared/v2/stack'
import { stopException } from '../../shared/v2/scene'
import {
  current, displayAddress, pairNames, stopCode, unique,
  type Candidate, type CaseFile, type Finding, type Judgment, type Pair, type Sample, type Strength
} from '../../shared/v2/case'
import type { NativeModule } from '../../shared/v2/native'
import { activeSite, compareHandoff, deviceCorroborated, deviceModule, handoff, requestSites } from '../../shared/v2/handoff'
import { accessModule, accessStatus, isInPage, callbackModule, canFaultDetails, linkedThread, mappedModule, moduleKey,
  nullExecution, pdoCheck, powerThreadAddressMatch, powerThreadVerified, targetLabel, threadLabel } from '../../shared/v2/operation'
import { positionObservation } from './access-peer'

export const folded=(n:string)=>n.toLowerCase().replace(/\.(sys|exe|dll)$/,'')
export { moduleKey }
export const isSystemPath=(n:string)=>/^(nt|ntkrnlmp|ntoskrnl|hal|wdf01000|fltmgr|ndis|storport|pci|acpi|dxgkrnl|win32kfull|win32kbase|ntfs|tcpip|classpnp|usbhub3|ksecdd|verifier|kernelbase)$/.test(folded(n))
export const exceptionFamily=(code:number)=>code===0x7e||code===0x1000007e
// 0x3B 的参数 3 指向 CONTEXT。它没有 0x7E 的独立异常记录，不可要求或声称两项印证。
export const contextFamily=(code:number)=>exceptionFamily(code)||code===0x3b
export const faultFamily=(code:number)=>exceptionFamily(code)||[0xa,0xd1,0x3b,0x1e,0x50].includes(code)
export const subtype=(s:Sample)=>s.open?.value.code===0x9f?Number(s.open.value.args[0]):undefined
export const resolveModule=(s:Sample,id?:string)=>s.modules.find(m=>m.loaded&&m.id===id)

// 仅投影对齐判断。构建标识、偏移和异常码不透传给模型。
export function compareFaultSites(a:Sample,b:Sample) {
  const x=a.fault?.value,y=b.fault?.value
  if(!x||!y||!a.open||!b.open)return
  const m=mappedModule(a,x.ip,x.mapping,x.moduleId),n=mappedModule(b,y.ip,y.mapping,y.moduleId)
  if(!m||!n)return
  const image=!!m.timestamp&&m.timestamp===n.timestamp&&m.size===n.size&&moduleKey(m.name)===moduleKey(n.name)&&
    (!m.checksum||!n.checksum||m.checksum===n.checksum)&&(!m.pdbKey||!n.pdbKey||m.pdbKey===n.pdbKey)
  const rva=!!x.rva&&!!y.rva&&/^0x[0-9a-f]{1,16}$/i.test(x.rva)&&/^0x[0-9a-f]{1,16}$/i.test(y.rva)&&BigInt(x.rva)===BigInt(y.rva)&&
    BigInt(x.ip)-BigInt(m.base)===BigInt(x.rva)&&BigInt(y.ip)-BigInt(n.base)===BigInt(y.rva)
  const statusCode=(s:Sample)=>{
    const open=s.open?.value
    if(!open||!(contextFamily(open.code)||open.code===0x1e)||!/^0x[0-9a-f]{1,16}$/i.test(open.args[0]??''))return
    const value=BigInt(open.args[0]!), low=BigInt.asUintN(32,value)
    if(value===low||value===BigInt.asUintN(64,BigInt.asIntN(32,low)))return low
  }
  const first=statusCode(a),second=statusCode(b)
  const status=first!==undefined&&second!==undefined?first===second:undefined
  const targets=[accessModule(a),accessModule(b)] as const
  const operations=canFaultDetails(a)&&canFaultDetails(b)
  const ioA=pageFailure(a),ioB=pageFailure(b)
  return {ioAligned:ioA&&ioB?ioA.code===ioB.code:undefined,imageCompatible:image,rvaAligned:rva,statusAligned:status,
    accessAligned:operations?x.access===y.access:undefined,
    targetClassAligned:operations&&x.detailed&&y.detailed&&x.targetClass&&y.targetClass?x.targetClass===y.targetClass:undefined,
    targetNameAligned:targets[0]&&targets[1]?moduleKey(targets[0].name)===moduleKey(targets[1].name):undefined}
}

/** 只保留与已知故障位置或当前 IRP 层确实处于同一加载映像的其他线程帧。 */
export function otherThreadHit(s:Sample) {
  const fault=s.fault?.value
  const site=activeSite(s)
  const primary=fault&&fault.contextIP!=='mismatch'&&fault.exceptionRecord!=='mismatch'?
    resolveModule(s,framePosition(s,fault).moduleId):site?.module
  if(!primary||isSystemPath(primary.name)||!s.threads)return
  if(!s.power?.value.threadId&&s.threads.value.threads.filter(t=>t.current).length!==1)return
  for(const stack of s.stacks) {
    const id=stack.value.threadId
    if(id===s.power?.value.threadId||id==='current'||id==='exception'||!stack.value.contextRestored)continue
    const row=s.threads.value.threads.find(t=>t.id===id&&!t.current)
    if(!row)continue
    const frame=stack.value.frames.find(f=>f.moduleId===primary.id&&framePosition(s,f).moduleId===primary.id)
    if(frame)return {module:primary,row,frame,refs:unique([s.open?.ref,site?s.power?.ref:s.fault?.ref,
      s.moduleRefs[primary.id],s.threadRefs?.[id]??s.threads.ref,stack.ref])}
  }
}
const problemSummary:Record<number,string> = {
  1:'内核返回路径中的 APC 状态不一致', 10:'在过高的中断级别访问了不可用的内存',
  0x1a:'内存管理器检测到内部不一致', 0x1e:'内核模式异常未被处理',
  0x3b:'系统服务执行时出现异常', 0x50:'系统访问了无效的非分页内存地址',
  0x7a:'内核数据页无法从存储设备读入', 0xc2:'内核内存池操作不符合约束',
  0xd1:'驱动程序在不允许的中断级别访问内存', 0xef:'关键系统进程意外终止',
  0xf4:'系统关键进程或线程意外终止', 0x101:'处理器未及时响应时钟中断',
  0x124:'硬件错误架构报告了不可恢复的错误',0x133:'DPC 看门狗检测到超时',
  0x139:'内核检测到关键数据结构受损',0x154:'存储组件遇到意外异常'
}
function explanation(s:Sample) {
  const code=s.open!.value.code
  if(exceptionFamily(code)) {
    const kind=stopException(s)
    return kind?'系统线程未能处理'+kind.title:'系统线程遇到未处理的异常'
  }
  if(code===0x1e && stopException(s))return '内核未能处理'+stopException(s)!.title
  if(code===0x9f) {
    if(subtype(s)===3) return '电源状态切换时，设备请求长时间没有完成'
    if(subtype(s)===4) return '电源切换等待即插即用同步时超时'
    return '驱动程序的电源状态转换出现异常'
  }
  return problemSummary[code]??'内核检测到无法继续运行的错误'
}
function uncertainty(m?:NativeModule) {
  if (!m) return '未获得可核对的模块记录'
  if (m.symbolState==='mismatch') return m.name+' 的符号标识不匹配，不采用该名称推断函数行为'
  if (m.symbolState!=='matched') return m.name+' 尚未核实 PDB，函数与类型信息需复查'
  if (!m.hasTypes) return m.name+' 未证实有可用的类型信息'
  return ''
}
export function describe(s:Sample):Finding {
  return describeSample(s)
}
function describeSample(s:Sample,incomplete?:ReadonlySet<string>):Finding {
  const base=s.open
  if(!base) return {
    target:s.id,code:'—',name:'',headline:s.status==='opening'?'正在读取转储':'未能读取故障现场',
    summary:s.error??'等待本机调试引擎返回结果。',location:'',level:'limited',
    candidates:[],gaps:[s.error??'尚未取得停止码'],next:'检查文件来源和调试组件后重试。',refs:[]
  }
  const code=base.value.code, id=stopCode(code), diag=diagnostic(code)
  const name=diag?.name??BUGCHECK_NAMES[id.toLowerCase()]??'UNKNOWN_BUGCHECK'
  const gaps:string[]=[], refs=[base.ref]
  const candidates:Candidate[]=[]
  let level:Strength='limited',location='',summary='当前只能确认停止条件。',next='核对当前栈、相关模块和停止参数，再选择专业调查路径。'
  const add=(m:NativeModule | undefined,info:Omit<Candidate,'name'|'version'|'moduleId'>)=>{
    if(!m||!s.moduleRefs[m.id]||candidates.some(c=>c.moduleId===m.id)) return
    candidates.push({...info,name:m.name,version:m.version,moduleId:m.id,refs:unique([...info.refs,s.moduleRefs[m.id]])})
  }
  if(code===0x9f) {
    const p=s.power?.value, sub=subtype(s), observation=handoff(s), w=observation.wait
    if(s.power) refs.push(s.power.ref)
    if(sub===3) {
      location=displayAddress(base.value.args[3])
      summary='第 4 参数指向受阻的电源 IRP。确定请求所在位置后，还需要查清谁在等谁。'
      next='核对当前请求栈位置与设备栈，再寻找交接记录、完成回调和等待线程。'
      const active=activeSite(s)
      if(!active) gaps.push('尚未定位请求的当前栈层，不能把设备栈的任一成员当作阻塞方')
      else {
        level='linked'
        const check=pdoCheck(s)
        if(check==='not_seen')gaps.push('PDO 附加链已遍历至末端，未见当前 IRP 槽的设备对象。需复核请求路径')
        else if(check==='incomplete')gaps.push('PDO 附加链未能完整遍历，不能据此排除当前 IRP 设备')
        else if(!deviceCorroborated(s))gaps.push('当前 IRP 设备尚未与 PDO 附加链交叉核对')
        if(check!=='unknown')refs.push(s.moduleRefs[active.module.id]!)
      }
      if(p?.threadObject==='unavailable')gaps.push('请求关联线程对象未能核验，不能据此识别等待线程')
      if(!w || w.state==='unknown') gaps.push('没有覆盖请求交接时刻的完整记录')
      if(observation.status==='unbound'&&s.waits) {
        refs.push(s.waits.ref)
        gaps.push('交接记录未能唯一绑定当前请求和栈层，请重新核对后标注')
      }
      if(w&&s.waits) {
        refs.push(s.waits.ref)
        const origin=w.origin==='manual'?'待复核的人工记录称':'合成事件显示'
        if(w.state==='queued') {
          summary=origin+'请求仍在发送前队列中。优先检查该队列的未完成依赖。'
          next='复核请求与队列的绑定和唤醒条件，排查上游依赖与超时取消路径。'
        } else if(w.state==='forwarded') {
          summary=origin+'请求已交给下层。仅由上层未发送来解释超时，与这条记录冲突。'
          next='检查下层操作和完成回调，同时保留上层改变时序的可能。'
        } else {
          summary+=' '+w.basis
          next='补充同一事件的在途记录，或在下轮复测中保留请求交接时间线。'
        }
      }
      const sites=requestSites(s).sort((a,b)=>Number(b.layer.current)-Number(a.layer.current))
      if(active&&p?.detailed){
        refs.push(s.moduleRefs[active.module.id]!)
        const target=targetLabel(active.layer)
        const callback=callbackModule(s,active.layer)
        if(target)summary+=' 当前层'+(active.layer.minor===3?'查询':'请求设置')+'的目标为 '+target+'。'
        else if(active.layer.minor===2||active.layer.minor===3)gaps.push('当前层的目标电源状态不可核实')
        if(callback){
          summary+=' 完成回调地址落在 '+callback.name+'，没有回调已执行的证据。'
          refs.push(s.moduleRefs[callback.id]!)
        }
      }
      const rows=sites.map(({layer,module})=>({layer,m:module,isInIRP:true}))
      const devices=(p?.devices??[]).map(layer=>({layer,m:deviceModule(s,layer),isInIRP:false}))
      for(const {layer,m,isInIRP} of [...rows,...devices]){
        if(!m) continue
        const bound=isInIRP&&observation.binding?.moduleId===m.id&&observation.binding.slot===layer.index
        const held=bound&&w?.state==='queued'
        const why=held?(w.origin==='manual'?'人工标注称请求在此层等待下发，待独立复核。':'发送前队列记录与本机受阻请求相符。'):isInIRP&&layer.current?'当前 IRP 栈位置关联该模块的设备。':
          isInIRP?'该设备出现在此请求的栈位置。':'设备栈包含该模块，请求是否经过该层仍待核实。'
        add(m,{role:isSystemPath(m.name)?'observer':isInIRP?'request':'participant',
          level:held||isInIRP&&layer.current?'linked':'limited',reason:why,
          against:bound&&w?.state==='forwarded'?(w.origin==='manual'?'人工标注称请求已交给下层，复核后可反驳请求仍留在本层的解释。':'交接记录反驳了请求留在本层的解释。'):'栈位置不能说明谁应完成请求，调用方也可能正在等待下层。',
          next,refs:unique([s.power?.ref,bound?s.waits?.ref:null])})
      }
      if(active&&p?.detailed) {
        const callback=callbackModule(s,active.layer)
        add(callback,{role:callback&&isSystemPath(callback.name)?'observer':'participant',level:'limited',
          reason:'当前请求槽记录的完成回调地址指向该模块。',against:'回调指针不能证明已执行、执行时机或完成责任。',
          next:'核对完成条件、回调执行记录以及上游处理结果。',refs:unique([s.power?.ref])})
      }
    } else if(sub===4) {
      const checked=powerThreadVerified(s)
      location=displayAddress(base.value.args[2])
      if(checked) {
        level='linked'
        summary='已核验第 3 参数所指的 PnP 持锁线程对象，需检查这条线程的等待依赖。'
        next='检查持有 PnP 锁的线程，核对阻塞依赖，不按 IRP 超时解释。'
      }else{
        summary='电源切换等待 PnP 同步超时。第 3 参数用于定位持锁线程，目前未能核实该对象。'
        const match=powerThreadAddressMatch(s)
        if(match) {
          summary+=' 枚举线程 '+match.row.id+' 与第 3 参数同址，仅能核对地址，尚未核验类型。'
          refs.push(...match.refs)
        }
        gaps.push('未核验第 3 参数对应的线程对象，当前 CPU 栈不能代替持锁线程栈')
        next='核对第 3 参数、内核符号和线程对象页，再追踪持锁线程的等待路径。'
      }
      if(checked&&(!p?.threadId||!s.stacks.some(st=>st.value.threadId===p.threadId))) gaps.push('尚未取得可核验的持锁线程栈')
    } else gaps.push('此电源子类型不适用阻塞 IRP 或 PnP 锁规则')
    const linked=linkedThread(s)
    if(linked) {
      summary+=' '+linked.role+'为'+threadLabel(linked.state,linked.waitReason)+'。'
      refs.push(...linked.refs)
      if(linked.state===5)gaps.push('等待态本身无法定位等待对象、阻塞方或持续时间')
    }
    if(!p?.triageVerified&&(sub===3||sub===4)) gaps.push('电源诊断结构未被核实，可能受符号或页面覆盖限制')
  } else if(faultFamily(code)) {
    const f=s.fault?.value
    if(s.fault) refs.push(s.fault.ref)
    const position=f&&framePosition(s,f)
    const m=resolveModule(s,position?.moduleId)
    const contradiction=f?.exceptionRecord==='mismatch'||f?.contextIP==='mismatch'
    const corroborated=exceptionFamily(code)&&f?.contextIP==='match'&&f.exceptionRecord==='match'
    location=position&&(m||position.recomputed)?position.label:displayAddress(f?.ip)
    if(f?.moduleId&&(m||position?.recomputed))refs.push(s.moduleRefs[f.moduleId]!)
    if(position?.note&&(position.recomputed||m&&f?.symbol&&!position.relative))gaps.push(position.note)
    const zero=nullExecution(s), accessKind=accessStatus(s)
    if(zero) {
      summary='异常记录、保存的 RIP 和停止参数共同印证零地址执行。当前 CPU 栈不能确定原调用方。'
      gaps.push('零地址无法归属到已加载模块，缺少转移到该地址之前的调用证据')
    } else if(contradiction) {
      level='conflict'
      summary=code===0x3b?'第 2 参数与保存上下文的指令地址冲突。暂缓归属判断。':'停止参数、异常记录或保存的指令地址互相矛盾。暂缓归属判断。'
      gaps.push('现场记录不一致，需要分别核对异常和上下文')
    } else if(m) {
      level=corroborated?'direct':'linked'
      const access=accessKind==='verified'&&f?.access?({read:'读',write:'写',execute:'执行'}[f.access]+'访问，'):''
      summary=access+'参数中的指令地址落在 '+m.name+' 的加载范围内。'+(corroborated?'上下文和异常记录均相符。':
        code===0x3b&&f?.contextIP==='match'?'保存的 RIP 与第 2 参数一致。仍需核实异常对象来源。':'仍需独立核实故障前的调用路径。')
    } else if(!position?.recomputed)gaps.push('指令地址没有唯一、完整的模块范围匹配')
    const io=pageCheck(s)
    const issue=io?'调入异常':'访问违规'
    if(accessKind==='missing_parameters')gaps.push(issue+'记录缺少操作或目标参数，不能判断读、写、执行及访问目标')
    else if(accessKind==='unknown_operation')gaps.push(issue+'记录中的操作类型无法识别，不能推断访问目标')
    else if(accessKind==='unverified'&&f?.exceptionRecord==='match')gaps.push(issue+'的操作和目标尚未核实，不能仅凭地址匹配推断')
    next=zero?'复核故障前的控制转移、回调记录和对象生存期，记录能重现该跳转的条件。':
      contextFamily(code)?'检查异常上下文栈、指令操作数和对象生存期，排除更早的内存破坏。':'核查访问对象的来源、上下文和此前的释放路径。'
    if(exceptionFamily(code)&&!corroborated&&!contradiction) gaps.push('异常记录和上下文尚未全部印证该地址')
    if(code===0x3b&&f?.contextIP!=='match'&&!contradiction)gaps.push('第 3 参数指向的上下文尚未印证该地址')
    if(contextFamily(code)&&!s.stacks.some(st=>st.value.threadId==='exception'))gaps.push('尚未取得保存的异常上下文栈')
    if(io){
      if(!contradiction)summary='页面调入失败。'+summary+' '+io.text
      if(!io.result)gaps.push(io.text)
      next=io.next
    }
    if(m) add(m,{role:contradiction?'possibleVictim':isSystemPath(m.name)?'observer':'site',level,
      reason:contradiction?'参数地址在模块范围内，但保存的现场互相冲突。':'故障指令地址唯一映射到此模块。'+(corroborated?'另有两项现场核验。':''),
      against:io?ioLimit:'发生异常的代码可能使用了上游传入的坏对象，现场位置不能证明损坏来源。',next,refs:[...refs]})
    if(!zero&&f?.detailed&&canFaultDetails(s)){
      const target=accessModule(s)
      if(target){
        summary+=' 被访问地址位于 '+target.name+' 的加载范围，不能据此推断对象来源。'
        refs.push(s.moduleRefs[target.id]!)
      }else if(f.targetClass==='zero'||f.targetClass==='low') {
        summary+=f.targetClass==='zero'?' 访问目标为零地址。':' 访问目标位于非零的低 64 KiB 地址范围。'
        if(!io)next='核对故障指令的寻址方式和基址寄存器，区分空指针、偏移错误与先前损坏。'
      }else if(f.targetMapping==='missing'&&s.moduleCoverage==='complete')summary+=' 访问目标不在已加载模块范围内，尚未确认对象来源。'
      if(f.targetPage==='unavailable')gaps.push('转储内目标字节不可读，不能据此推断故障时的页权限')
      if(f.targetPage==='captured')summary+=' 调试器能读取目标处一个字节，不能推断运行时访问权限。'
    }
  } else if(code===0x124) {
    summary='WHEA 捕获了错误，栈中的上报路径无法定位故障部件。'
    next='结合第 2 参数所指的错误记录和同机硬件事件日志定位错误源。'
  } else if(code===0x133) {
    summary=Number(base.value.args[0])===0?'单次 DPC 或 ISR 执行超过允许时间。':'需要区分累计高 IRQL 停留和单次超时。'
    next='结合各处理器调用栈和下一轮时序跟踪，避免仅凭超时采样点归责。'
  }
  if(diag){
    summary=(code===0x124?summary+' ':'')+diag.summary
    next=(code===0x124?next+' ':'')+diag.next
    gaps.push('缺少同机的采集来源、事件及重启时间线')
  }
  const linkedId=powerThreadVerified(s)?s.power?.value.threadId:undefined
  const preferred=s.power?.value.threadId??'exception'
  const stacks=[...s.stacks].sort((a,b)=>Number(b.value.threadId===preferred)-Number(a.value.threadId===preferred))
  for(const stack of stacks) {
    const thread=stack.value.threadId
    if(!['exception','current',preferred].includes(thread))continue
    const {frames,truncated,contextRestored}=stack.value
    const start=gaps.length
    if(truncated)gaps.push('调用栈只覆盖已读部分，尾部未完整展开')
    if(!contextRestored)gaps.push('调试器未恢复原线程上下文，需要重开会话')
    if(!frames.length)gaps.push('未取得可核验的栈帧')
    else if(frames.length===1&&!truncated)gaps.push('仅取得栈顶，无法核实完整调用路径')
    if(frames.some(f=>f.mapping!=='unique'))gaps.push('有栈帧无法唯一映射到模块，调用路径仅供局部核对')
    if(incomplete?.has(stack.ref)&&gaps.length===start)gaps.push('部分调用栈未完整核实，需检查原始记录')
    if(gaps.length>start)refs.push(stack.ref)
    // 处理电源超时的 CPU 不一定参与了受阻请求。未绑定的栈仍可检查，不能代替请求或锁主证据。
    if(subtype(s)===3 && thread==='current' && frames.length && !linkedId && !activeSite(s)) {
      gaps.push('当前 CPU 的停机栈不能替代受阻请求或关联线程的路径')
      refs.push(stack.ref)
    }
    if(diag)continue
    if((subtype(s)===3||subtype(s)===4)&&thread!==linkedId||thread===s.power?.value.threadId&&thread!==linkedId||
      exceptionFamily(code)&&BigInt(base.value.args[1]!)===0n)continue
    for(const frame of stack.value.frames){
      if(frame.mapping!=='unique'||candidates.length>=10||candidates.some(c=>c.moduleId===frame.moduleId)) continue
      const m=resolveModule(s,framePosition(s,frame).moduleId)
      add(m,{role:m&&isSystemPath(m.name)?'observer':'participant',level:'limited',
        reason:(thread==='exception'?'异常现场':thread==='current'?'当前线程':subtype(s)===3?'请求关联线程':'持锁线程')+'栈的第 '+frame.index+' 帧在此模块内。',
        against:'栈帧仅表示调用路径的一部分，不能单独作为责任证据。',
        next:'查清该帧与故障对象、请求或等待条件之间是否有直接联系。',refs:unique([stack.ref,s.threadRefs?.[thread],thread===s.power?.value.threadId?s.power.ref:undefined])})
    }
  }
  const ranks={direct:0,linked:1,conflict:2,limited:3}
  const hit=otherThreadHit(s)
  if(hit) {
    summary+=' 另一线程 '+hit.row.id+' 第 '+hit.frame.index+' 帧也位于 '+hit.module.name+'，尚不能证明共享对象或时序关系。'
    refs.push(...hit.refs)
  }
  candidates.sort((a,b)=>ranks[a.level]-ranks[b.level]||Number(a.role==='observer')-Number(b.role==='observer'))
  const lead=candidates[0]
  if(lead) {
    const limit=uncertainty(resolveModule(s,lead.moduleId))
    if(limit)gaps.push(limit)
    refs.push(...lead.refs)
  } else if(!diag)gaps.push('当前没有可指名的模块证据')
  if(s.moduleCoverage!=='complete') gaps.push('模块清单覆盖不全')
  if(s.error)gaps.unshift(s.error)
  return {target:s.id,code:id,name,headline:diag?.headline??explanation(s),summary,location,level,candidates,gaps:unique(gaps),next,refs:unique(refs)}
}

export function compare(a:Sample,b:Sample, findings:Finding[]):Pair {
  const left=findings.find(f=>f.target===a.id)!,right=findings.find(f=>f.target===b.id)!
  const refs=unique([a.open?.ref,b.open?.ref,a.power?.ref,b.power?.ref,a.fault?.ref,b.fault?.ref,a.waits?.ref,b.waits?.ref])
  const pair:Pair={left:a.id,right:b.id,kind:'unknown',reason:'可比较的故障事实不足。',common:[],conflicts:[],missing:[],refs,
    next:'保留为两个样本，补齐现场和复现条件。'}
  if (a.file.sha256&&a.file.sha256===b.file.sha256&&a.file.bytes===b.file.bytes&&a.actions.hash&&b.actions.hash) {
    pair.refs=[a.actions.hash,b.actions.hash]
    return {...pair,kind:'duplicate',reason:'文件长度与完整 SHA-256 均一致。',next:'只记一次独立故障，保留两份原件及来源。'}
  }
  if(!a.open||!b.open){pair.missing.push('至少一个样本没有可读的停止参数');return pair}
  const code=a.open.value.code
  const diagnosticA=diagnostic(code),diagnosticB=diagnostic(b.open.value.code)
  if(diagnosticA||diagnosticB){
    const same=code===b.open.value.code
    if(same)pair.common.push('诊断码相同')
    pair.missing.push('需要逐机核实采集方式和时间线')
    return {...pair,reason:'包含实时转储或双用途诊断码，不能仅凭快照认定重复蓝屏。',next:'分别核对采集来源、设备事件和重启记录。'}
  }
  const sameCode=code===b.open.value.code||exceptionFamily(code)&&exceptionFamily(b.open.value.code)
  if(sameCode) pair.common.push(left.code===right.code?left.code:'系统线程异常系列')
  else pair.conflicts.push(left.code+' 与 '+right.code+' 的停止机制不同，仍可能有共同上游')
  const overlap=left.candidates.filter(c=>c.role!=='observer'&&right.candidates.some(r=>moduleKey(r.name)===moduleKey(c.name)))
  for(const c of overlap.slice(0,3)) {
    const other=right.candidates.find(r=>moduleKey(r.name)===moduleKey(c.name))!
    pair.common.push('路径中均有 '+c.name)
    pair.refs=unique([...pair.refs,...c.refs,...other.refs])
    if(c.version&&other.version&&c.version!==other.version) pair.conflicts.push(c.name+' 版本不同，不足以判断修复成败')
  }
  if([left.level,right.level].includes('conflict')){
    pair.conflicts.push('至少一份异常现场自身存在冲突')
    return {...pair,reason:'先解决单份现场的矛盾，再比较归属。'}
  }
  if(!sameCode) return {...pair,reason:overlap.length?'不同停止码只有共同参与模块，缺少共同机制证据。':'停止机制不同，缺少能联系两个现场的直接证据。'}
  if(code===0x9f) {
    if(subtype(a)!==subtype(b))return {...pair,reason:'电源故障的参数子型不同，不能仅因停止码相同而合并。'}
    if(subtype(a)!==3){
      const x=linkedThread(a),y=linkedThread(b)
      if(subtype(a)===4&&x&&y) {
        pair.refs=unique([...pair.refs,...x.refs,...y.refs])
        if(x.state===5&&y.state===5){
          pair.common.push('两份持锁线程均处于等待态')
          if(x.waitReason!==undefined&&y.waitReason!==undefined){
            if(x.waitReason===y.waitReason)pair.common.push('等待原因码一致，不能据此匹配等待对象')
            else pair.conflicts.push('持锁线程等待原因码不同')
          }
        }else if(x.state!==y.state)pair.conflicts.push('持锁线程调度状态不同')
        pair.missing.push('持锁线程所等待的对象和等待链尚不能对齐')
      }
      return {...pair,reason:'同为电源故障，缺少可以对齐的等待依赖。'}
    }
    const first=handoff(a), second=handoff(b)
    const x=first.wait, y=second.wait
    const aa=requestSites(a),bb=requestSites(b)
    if(!aa.length||!bb.length){
      pair.missing.push('没有两边可核对的 IRP 栈记录，附加设备或线程栈重叠不能补足')
      return pair
    }
    pair.common.push('均为阻塞电源 IRP')
    // 附加链或无关线程中的相同名称无法证明 IRP 实际经过了同一层。
    const shared=aa.filter(l=>!isSystemPath(l.module.name)&&bb.some(r=>moduleKey(l.module.name)===moduleKey(r.module.name)&&
      l.binding.major===r.binding.major&&l.binding.minor===r.binding.minor))
    const comparison=compareHandoff(a,b)
    const primary=activeSite(a),other=activeSite(b)
    if(primary&&other&&comparison.target!=='unknown'){
      const x=targetLabel(primary.layer),y=targetLabel(other.layer)
      pair.refs=unique([...pair.refs,a.moduleRefs[primary.module.id],b.moduleRefs[other.module.id]])
      if(comparison.target==='different'){
        pair.conflicts.push(a.id+' 当前请求目标 '+x+'，'+b.id+' 当前请求目标 '+y)
        return {...pair,reason:'当前电源请求目标不同（'+a.id+' 为 '+x+'，'+b.id+' 为 '+y+'），不能直接对照交接状态或认定同一等待条件。',
          next:'按 '+x+' 与 '+y+' 两个目标分别复现，核对上游触发条件和各自的交接时序。'}
      }
      pair.common.push('当前电源请求目标均为 '+x)
    }
    if(first.binding)pair.refs=unique([...pair.refs,a.moduleRefs[first.binding.moduleId]])
    if(second.binding)pair.refs=unique([...pair.refs,b.moduleRefs[second.binding.moduleId]])
    const unchecked=[a,b].filter(s=>activeSite(s)&&!deviceCorroborated(s))
    if(unchecked.length){
      pair.missing.push(...unchecked.map(s=>s.id+(pdoCheck(s)==='not_seen'?' 的 PDO 附加链未见活动 IRP 设备':' 的 PDO 附加链尚未印证活动 IRP 设备')))
      return {...pair,reason:'请求槽与设备链未能相互印证，暂不按交接记录合查或排除。',next:'核验两份转储的 PDO、附加设备链和请求路径。'}
    }
    const compareAt='核对两台设备各自请求的发送前队列和下层交接记录。'
    if(first.status==='unbound'||second.status==='unbound') {
      pair.missing.push('至少一份交接记录未绑定当前请求栈层')
      return {...pair,reason:'交接记录的请求或栈层无法核验，不据此判断共同等待条件。',next:compareAt}
    }
    if(x?.state==='unknown'||y?.state==='unknown') {
      pair.missing.push(...[a,b].filter(s=>s.waits?.value.state==='unknown').map(s=>s.id+' 缺少交接区间'))
      return {...pair,reason:'交接记录存在缺口。未观察到交接不能证明请求仍留在队列。',next:'保持关联，补抓完整交接区间。'}
    }
    if(x&&y&&comparison.comparable) {
      const prefix=comparison.manual?'根据待复核的人工标注，':''
      if(x.state!==y.state) {
        pair.conflicts.push((x.state==='queued'?a.id:b.id)+' 在发送前等待，'+(x.state==='forwarded'?a.id:b.id)+' 已交给下层')
        return {...pair,kind:'separate',reason:prefix+'同一阶段观察到不同的交接状态，反驳“都停在发送前”的解释。',
          next:'分开复现两条等待路径，仍需排查共同的上游时序。'}
      }
      if(x.state==='queued'&&y.state==='queued'){
        pair.common.push(prefix+'同一操作阶段、同名请求层有发送前等待记录')
        return {...pair,kind:'joint',reason:prefix+'同一操作阶段的请求均在同名模块处标为发送前等待。仍需确认各自的等待条件。',
          next:'优先合查，分别验证队列唤醒条件和修复后表现，暂不合并缺陷。'}
      }
    }
    if(comparison.phase==='different')pair.missing.push('两份交接记录的操作阶段尚未对齐')
    if(comparison.owner==='different')pair.missing.push('两份交接记录所指请求层不同')
    if(comparison.operation==='different')pair.missing.push('两个请求层的电源操作不同')
    if(x&&y&&comparison.operation==='unknown')pair.missing.push('同一层的电源操作或目标状态尚未核实')
    if(!x||!y)pair.missing.push('仍需逐机核实请求交接状态')
    return {...pair,kind:shared.length?'similar':'unknown',reason:x&&y&&!comparison.comparable?
      '交接记录的请求层、操作或阶段未对齐，不能相互印证或反驳。':
      shared.length?'受阻请求与参与路径相似，不能据此推断同一阻塞方。':'同一超时子型，缺少共同的请求路径。',next:compareAt}
  }
  if(faultFamily(code)){
    const x=a.fault?.value, y=b.fault?.value
    const m=resolveModule(a,x?.moduleId), n=resolveModule(b,y?.moduleId)
    if(!x||!y||!m||!n||x.mapping!=='unique'||y.mapping!=='unique') { pair.missing.push('存在未唯一映射的指令地址'); return pair }
    const match=compareFaultSites(a,b)
    pair.refs=unique([...pair.refs,a.moduleRefs[m.id],b.moduleRefs[n.id]])
    const paging=isInPage(a)&&isInPage(b)
    if(paging){
      if(match?.ioAligned===false)pair.conflicts.push('下层 I/O 状态不同')
      else if(match?.ioAligned===true)pair.common.push('调入异常的下层状态码相同')
      else pair.missing.push('下层 I/O 状态尚未核齐')
    }
    if(match?.accessAligned===false)pair.conflicts.push('访问类型不同')
    if(match?.statusAligned===false){
      pair.conflicts.push('异常状态码不同')
      if(match.imageCompatible&&match.rvaAligned){
        pair.common.push('模块映像标识相近，故障 RVA 一致')
        return {...pair,reason:'故障位置相符，但异常状态码不同。暂不能归为同一缺陷。',next:'分别核对异常类型与触发条件，比较是否存在共同上游。'}
      }
    }
    if(match&&match.statusAligned===undefined&&(contextFamily(code)||code===0x1e)){
      pair.missing.push('异常码非规范或不完整')
      return {...pair,reason:'异常类型尚不能比对，暂缓归并。'}
    }
    if(match?.targetClassAligned===false)pair.conflicts.push('访问目标所在地址类别不同')
    if(match?.targetNameAligned!==undefined){
      pair.refs=unique([...pair.refs,a.moduleRefs[x.targetModuleId!],b.moduleRefs[y.targetModuleId!]])
      if(match.targetNameAligned)pair.common.push('访问目标分别位于同名模块的加载范围内')
      else pair.conflicts.push('访问目标落在不同名称的模块内')
    }
    if(match?.imageCompatible&&match.rvaAligned&&match.accessAligned!==false&&match.statusAligned!==false){
      pair.common.push('模块映像标识相近，故障 RVA 一致')
      if(paging){
        const one=pageFailure(a),two=pageFailure(b)
        if(!one||!two)return {...pair,kind:'similar',reason:'故障指令位置相符，下层 I/O 状态尚未核齐。',next:'分别核对异常记录第三个参数，再比较调入失败的原因。'}
        const reason=match.ioAligned
          ? '故障位置与下层状态相符（'+one.label+'）。仍需确认设备、请求和时间线。'
          : '故障位置相符，下层 I/O 状态不同。'+a.id+' 为'+one.label+'，'+b.id+' 为'+two.label+'。暂缓合并，不能排除共同上游。'
        return {...pair,kind:'similar',reason,next:'分开核对每台机器的设备身份及同期 I/O 事件。'}
      }
      if(match.targetClassAligned===false||match.targetNameAligned===false)
        return {...pair,kind:'similar',reason:'故障指令位置相符，但访问目标存在差异，不能推断对象来源相同。',next:'分别核对访问目标的来源及传入路径。'}
      return {...pair,kind:'similar',reason:'故障位置相符。相同的访问点可能接收多种来源的异常对象。',next:'比较异常对象来源和上一层调用者，按相同复现条件交叉验证。'}
    }
    if(!match?.imageCompatible||!match.rvaAligned)pair.missing.push('缺少相同映像与可对齐的故障偏移')
  }
  return {...pair,reason:'停止码或参与路径相似，不能单凭共现判断为重复缺陷。'}
}

export function revise(file:CaseFile,trigger:string,extra:string[]=[]):Judgment {
  const prev=current(file)
  const incomplete=new Set(file.evidence.filter(e=>e.coverage!=='complete').map(e=>e.id))
  const samples=file.samples.map(s=>observationView(file,s))
  const findings=samples.map(s=>describeSample(s,incomplete))
  const pairs=samples.flatMap((s,i)=>samples.slice(i+1).map(t=>compare(s,t,findings)))
  // 两个位置假设可同时成立：某对的指令相似，另一对的访问目标互相对齐。
  // 新的观察会修改论据与下一步，不能据此把两份事故合并。
  for(const row of pairs){
    if(row.kind!=='similar'&&row.kind!=='unknown')continue
    const a=samples.find(s=>s.id===row.left)!,b=samples.find(s=>s.id===row.right)!
    const position=positionObservation(file,a,b)
    if(!position)continue
    row.refs=unique([...row.refs,...position.refs])
    if(position.conflict)row.conflicts.push(position.text)
    else row.common.push(position.text)
    row.reason=position.text+' '+position.limit
    row.next=position.next
  }
  const changes:string[]=[...extra]
  for(const row of pairs) {
    const old=prev?.pairs.find(p=>p.left===row.left&&p.right===row.right)
    if(old?.kind!==row.kind)changes.push(row.left+' / '+row.right+' · '+(old?pairNames[old.kind]+' → ':'')+pairNames[row.kind])
    else if(old.reason!==row.reason)changes.push(row.left+' / '+row.right+' · '+row.reason)
  }
  for(const row of findings) {
    const old=prev?.findings.find(f=>f.target===row.target)
    if(!old)changes.push(row.target+' · '+row.code+' '+row.headline)
    else if(old.summary!==row.summary||old.level!==row.level)changes.push(row.target+' · '+row.summary)
    else if(old.location!==row.location)changes.push(row.target+' · 位置更新为 '+row.location)
    else if(old.next!==row.next||old.gaps.join()!==row.gaps.join())changes.push(row.target+' · 待核实事项已更新')
  }
  if(prev&&!changes.length&&JSON.stringify([findings,pairs])===JSON.stringify([prev.findings,prev.pairs]))return prev
  if(!changes.length)changes.push('更新了依据，现有判断保持不变')
  const result={version:(prev?.version??0)+1,evidenceCount:file.evidence.length,
    at:new Date().toISOString(),trigger,changes,findings,pairs}
  file.judgments.push(result)
  return result
}
