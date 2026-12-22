import { z } from 'zod'
import type { ApiUsage, AppSettings, JointDiagnosis, ReportV1 } from '../shared/contracts'
import type { ChatRequest } from './kimi-client'
import { exceptionStatus, readContext, readPower, trapLink } from './diagnosis'
import { BUGCHECK_NAMES } from '../shared/bugcheck'
import { poolAddressMismatch, unloadedCount, badStack } from './call-path'
import { commandFailed, hex, triage } from './triage'

type Question = 'check_context' | 'check_stack' | 'check_power'
type Turn = JointDiagnosis['rounds'][number]
type Answer = { value: unknown; usage: ApiUsage }
type Fact = string | number | boolean
type Probe = { action: Question; fact: Record<string, Fact>; turn: Turn }
const knownExceptions = new Set(['c0000096','c0000005','c000001d','c0000094','c00000fd','80000003','80000002','c0000006','c0000409'])

// 展示实际交给模型的值，不把本机推导或模型未索取的线索算作发送内容。
function featureLabels(facts: Record<string,Fact>) {
  const labels: Record<string,string> = {
    stop:'停止码', location:'定位', exception:'异常类型',phase:'调用阶段',stack_family:'系统调用类别',
    pool_type:'内存池子类型',caller_match:'调用方地址匹配',alignment_match:'释放地址对齐',
    unloaded_name_match:'同名卸载记录',power_type:'电源子类型',watchdog_type:'超时子类型',
    saved_ip:'指令指针',exception_record:'异常记录',trap_return_agrees:'陷阱帧返回地址一致',
    repeated_module:'连续同模块帧',power_operation:'电源操作',same_request_in_power_queue:'电源队列命中'
  }
  const values:Record<string,string> = {
    true:'是', false:'否', match:'相符',unavailable:'未读取', not_applicable:'不适用',
    mapped:'指令已定位', trap:'栈上候选',pool:'释放路径',power:'电源请求',system:'系统组件',
    automatic:'调试器候选',conflict:'有冲突',none:'未定位',other:'未发送具体数值',
    driver_entry:'驱动初始化',audio_free:'音频驱动释放内存',pool_free:'释放内核内存',
    wait_wake:'唤醒等待',sequence:'电源序列',set:'设置',query:'查询',
    audio:'音频',network:'网络',storage:'存储',graphics:'图形'
  }
  return Object.entries(facts).map(([key,value])=>(labels[key] ?? key)+' · '+(values[String(value)] ?? String(value)))
}

// 自动模式不序列化任何原始文本或“脱敏后的整段文本”。字段来自枚举、布尔值及有界计数。
// 标题、驱动/函数/主机名、偏移、证据编号、时间、地址和路径都留在本机。
export function jointPlan(report: ReportV1) {
  const {bugcheck: check, evidence, brief} = report
  if (!brief || report.synthetic || report.fromHtml || !/^0x[1-9a-f][0-9a-f]{0,7}$/.test(check.code)) return
  const stop = evidence.find(e=>e.category==='bugcheck' && !commandFailed(e.content))
  const recorded = stop?.content.match(/\bBugcheck\s+(?:code\s*[:=]?\s*)?(?:0x)?([0-9a-f]{1,8})\b/i)?.[1]
  if (!stop || !recorded || '0x'+hex(recorded) !== check.code) return
  const published = Object.hasOwn(BUGCHECK_NAMES,check.code)
  const status = exceptionStatus(check)
  const sub = hex(check.parameters[0])
  const flags: Record<string, Fact> = {
    stop: published ? check.code : 'other', location: brief.basis
  }
  // 未登记的停止码可能是专有值。只概括可辨认的系统调用类别，不透传数值或行文本。
  if (!published) {
    const stack = evidence.find(i=>i.category==='stack' && !badStack.test(i.content) && !commandFailed(i.content))
    const sites = stack?.content.split(/\r?\n/).flatMap(line=>
      line.match(/\s:\s+(nt|portcls|ndis|tcpip|storport|classpnp|dxgkrnl|dxgmms2|acpi|pci|fltmgr|ntfs)!\w+/i)?.[0] ?? []).slice(0,8).join(' ')
    if (!sites) return
    const signals = [['audio', /portcls!/i],['network',/ndis!|tcpip!/i],
      ['storage',/storport!|classpnp!|fltmgr!|ntfs!/i],['graphics', /dxgkrnl!|dxgmms2!/i],
      ['power',/acpi!|nt!Pop/i],['pool',/nt!Ex(?:Free|Allocate)Pool/i]] as const
    const matches = signals.filter(([,pattern])=>pattern.test(sites))
    if (matches.length !== 1) return
    flags.stack_family = matches[0]![0]
  }
  if (brief.phase) flags.phase=brief.phase
  if (brief.phase==='driver_entry' && unloadedCount(brief.subject,evidence)) flags.unloaded_name_match=true
  if (check.code==='0xc2' && ['99','6','7'].includes(sub??'')) {
    flags.pool_type='0x'+sub
    if (brief.basis==='pool') flags.caller_match=true
    if (poolAddressMismatch(check, report.dump.architecture)) flags.alignment_match=false
  }
  if (status && knownExceptions.has(status)) flags.exception = '0x' + status
  if (check.code==='0x9f' && ['3','4'].includes(sub??'')) flags.power_type = Number(sub)
  if (check.code==='0x133' && ['0','1'].includes(sub??'')) flags.watchdog_type = Number(sub)
  const possible: Probe[] = []
  const context = readContext(evidence)
  if (context && brief.basis === 'mapped' && (context.rip==='match'||context.exception==='match')) {
    const ip = context.rip==='match', rec = context.exception==='match'
    possible.push({ action:'check_context', fact:{ saved_ip:ip?'match':'unavailable', exception_record:rec?'match':check.code==='0x3b'?'not_applicable':'unavailable' },
      turn: { question:'故障现场与停止码指向同一处吗？',
        result:ip && rec ? '两处都对上了。异常记录和保存的指令指针支持同一位置。' :
          ip ? '保存的指令指针与故障地址一致。' : '异常记录中的地址和异常码都与停止码一致。',
        evidenceIds:[stop.id,context.id] } })
  }
  const link = trapLink(check,evidence)
  if (link && ['mapped','trap'].includes(brief.basis) && link.count>1) {
    possible.push({ action:'check_stack', fact:{ trap_return_agrees:true, repeated_module:true },
      turn:{question:'异常地址能否接上同一模块的调用路径？',
        result:'陷阱帧返回地址和异常地址一致，紧接着有 ' + link.count + ' 个同模块栈帧。',
        evidenceIds:[stop.id,link.id]} })
  }
  const power=readPower(check,evidence)
  if (power && brief.basis==='power') {
    possible.push({action:'check_power',fact:{ power_operation:['wait_wake','sequence','set','query'][power.minor]! },
      turn:{question:'这是哪一种电源请求？',result:'在对应设备层核实了“'+power.operation+'”请求，优先复测相关电源操作。',
        evidenceIds:[stop.id,power.id,power.imageId]}})
  } else if (check.code==='0x9f' && sub==='3') {
    const match = triage(check,evidence)?.evidenceIds.filter(id=>id!==stop.id) ?? []
    if (match.length) possible.push({action:'check_power',fact:{ same_request_in_power_queue:true },
      turn:{ question:'超时请求还在电源队列中吗？',result:'队列里找到了相同的电源请求，仍需区分具体的设备层。',
        evidenceIds:[stop.id,...match]} })
  }
  const first: Turn = {question:'哪些本地事实参与了诊断？',
    result:brief.cause+(brief.basis==='mapped'?' 已找到指令所在模块。':brief.basis==='trap'?' 栈上有可复查的线索。':
      brief.basis==='pool'?' 已核实释放函数的直接调用方。':brief.basis==='power'?' 找到了超时请求经过的设备层。':brief.basis==='conflict'?' 定位证据冲突。':' 未锁定责任驱动。'),
    evidenceIds:[...new Set([stop.id,...brief.reasons.flatMap(r=>r.evidenceIds)])] }
  return { flags, possible, first }
}

const instruction = `你参与 Windows 内核蓝屏诊断。用户是测试人员，只提供了转储，无法手工配置符号。
输入只含本机提取的结构化事实。location=mapped 表示故障指令位于一个已加载模块，trap 是陷阱帧后的线索，power 指该电源请求所在的设备层，automatic 仅是调试器候选，system 是系统组件，conflict 是证据冲突，none 是无法定位。位置不等于责任。match 表示匹配，mismatch 才表示冲突。unavailable 是未能读取，not_applicable 是此类蓝屏不使用该字段。不得将缺失、未读、不适用表述成不一致，不得猜测任何未提供的事实。
phase=driver_entry 表示故障发生在驱动加载初始化路径。unloaded_name_match 表示曾有同名映像卸载，不能当作同版本或多次蓝屏。phase=pool_free 是释放内核内存，audio_free 是音频驱动释放内核内存，只知道路径，不知道当时的用户操作。location=pool 且 caller_match 表示已核实释放函数的直接调用方，不能确定更早的写入者。pool_type=0x99 是释放地址无效，也可能池头已坏，不能认定重复释放。alignment_match=false 表示不满足常规分配起点对齐，优先核对释放指针。0x6 或 0x7 表示重复释放。stop=other 隐去了未知停止码，stack_family 只说明调用栈经过该子系统，不得推断停止类型或责任。
优先采用能从现场直接推出的对照条件。尤其有同名卸载记录时，比起泛泛比较负载，更有判别力的是固定版本和等待时间，比较首次与重复触发原操作。只要求用户观察操作、轮次、是否蓝屏等可见现象。不能把试验结果当成根因证明。
你能决定是否需要补证。只有会改变排查优先级的具体缺口才使用 available 中的一个操作。check_context 核对异常现场，check_stack 核对陷阱帧后的路径，check_power 核对电源请求。没有缺口就立即 finish。不为凑轮数索取证据。补证时 focus、insight 和 next 都填空字符串。
watchdog_type 为 1 表示高优先级占用累计超时，不能推断某一次回调超时。为 0 才是一次执行超时。power_type 为 3 是设备电源请求阻塞，为 4 是等待即插即用同步超时。
测试人员只能在测试机上控制普通变量，如触发步骤、负载、等待时间和已获准的对照版本。一次只改变一个条件，说明对照组和观察结果。设备的型号、用途和能否拆卸均未知。不要要求用户插拔或禁用设备、更改系统配置、判断内核状态、采集跟踪、统计内核计数器或分析新转储。
如果是电源请求超时，优先固定外设，比较同一电源操作在空闲与有负载时的结果，或只改变操作前等待时长。设置电源状态不代表已知是睡眠、唤醒还是关机。
finish 时给出三项能直接写进缺陷单的中文。focus 用一两句说明本例最值得优先查的机制和依据，给出次选解释，分清事实和推测。next 设计一个可执行的小实验，明确固定条件、唯一变量、对照组和记录项。insight 说清什么结果支持首选机制，什么结果提示应转查另一个解释。各不超过 95 字。三项相互补充，使用日常中文。不能仅泛泛要求切换两个版本和重试。不要重复停止码定义，不讲内部流程。界面已经显示事实和定位边界。用“若观察到什么，优先查什么，否则转查什么”的思路写 insight，说明新增证据如何改变排查方向。除冲突外，不要重复证据不足、暂不能定责等套话。
仅称“该模块”或“该设备”，不输出具体名称、地址、版本、命令、路径、网址、百分比或凭空的硬件故障。不要叫用户自行配置符号、执行指令、禁用防护或在生产机尝试。冲突时明确无法定责。不要输出思考过程。只输出 JSON 对象。`

function makeRequest(settings:AppSettings, model:string, facts:Record<string,Fact>[], available:string[]) {
  const schema = {type:'object',additionalProperties:false,required:['action','focus','insight','next'],
    properties:{ action:{type:'string',enum:['finish',...available]},focus:{type:'string'},insight:{type:'string'},next:{type:'string'} }}
  const code = settings.selectedProviderId==='kimi-code'
  const body: ChatRequest = {
    model,stream:true,reasoning_effort:settings.reasoningEffort,max_completion_tokens:4096,
    messages:[
      {role:'system',content:instruction+(code?'\nJSON schema\n'+JSON.stringify(schema):'')},
      {role:'user',content:JSON.stringify({round:facts.length,facts,available})}
    ],
    ...(!code?{response_format:{type:'json_schema',json_schema:{name:'joint_diagnosis',strict:true,schema}}}:{})
  }
  return JSON.stringify(body)
}

const resultSchema = z.strictObject({action:z.enum(['finish','check_context','check_stack','check_power']),
  focus:z.string().trim().max(170),insight:z.string().trim().max(170),next:z.string().trim().max(170)})
export class JointStopped extends Error {}

function usable(text:string) {
  return /[\u4e00-\u9fff]{3}/.test(text) && !/(?:\.sys\b|\.dll\b|\.exe\b|0x[\da-f]+|\[\w+_\d+\]|[\\\/]|https?:|[%％]|确认为根因|确定是|必然|直接定责|手动配置|安装符号|禁用|卸载驱动|关闭防护|拔出|插拔|拔掉|断开|拔下|(?:移除|卸下|拆除|更换|断电|卸载|停用|关闭)[^。]{0,12}(?:设备|硬件|驱动|外设|防护|电源|磁盘)|格式化|删除|重装|修改注册表|内核计数器|采集跟踪|采集内核|powershell|cmd\.exe|[`<>])/i.test(text)
}

export async function runJoint(options:{
  report:ReportV1;settings:AppSettings;model:string;signal:AbortSignal
  ask:(body:string)=>Promise<Answer>
  onStep:(round:number,turn:Turn)=>Promise<void>
}) {
  const {report,settings,model,signal}=options
  const plan=jointPlan(report)
  if(!plan)throw new JointStopped('当前转储没有可供联合诊断的结构化事实')
  const facts=[plan.flags], rounds=[plan.first]
  const remaining=new Map(plan.possible.map(probe=>[probe.action,probe]))
  const usage:ApiUsage[]=[]
  while(rounds.length<=3){
    signal.throwIfAborted()
    const turn=rounds.at(-1)!
    await options.onStep(rounds.length,turn)
    signal.throwIfAborted()
    const response=await options.ask(makeRequest(settings,model,facts,rounds.length<3?[...remaining.keys()]:[]))
    signal.throwIfAborted()
    usage.push(response.usage)
    const data=resultSchema.safeParse(response.value)
    if(!data.success)throw new JointStopped('AI 没有返回可用的诊断建议')
    const {action,focus,insight,next}=data.data
    if(action==='finish'){
      if(!usable(focus)||!usable(insight)||!usable(next)||new Set([focus,insight,next]).size!==3)throw new JointStopped('AI 建议缺少依据或可执行的复测步骤')
      if (plan.flags.location==='conflict' && (!/冲突|矛盾|无法定责|不能定责|分歧|不一致/.test(focus) ||
          /确认(?:是|为)|一致指向|与[^。]{1,12}(?:一致|匹配)/.test(focus))) throw new JointStopped('AI 忽略了本机定位冲突')
      if (plan.flags.location!=='conflict' &&
        /(?:异常记录|指令指针|保存的现场|故障地址|故障现场|上下文|证据|记录与)[^。；，]{0,16}(?:矛盾|冲突|不一致|不匹配|不符|对不上)/.test(focus+'。'+insight+'。'+next)) {
        throw new JointStopped('AI 对异常现场的判断与本机证据不一致')
      }
      const joint: JointDiagnosis={focus,insight,next,rounds:rounds.map((r,i)=>({...r,features:featureLabels(facts[i]!)}))}
      const all=(key:'promptTokens'|'completionTokens'|'totalTokens')=>usage.every(x=>x[key]!==undefined)
        ? usage.reduce((sum,x)=>sum+x[key]!,0):undefined
      return {joint,apiUsage:{model,providerId:settings.selectedProviderId,promptTokens:all('promptTokens'),
        completionTokens:all('completionTokens'),totalTokens:all('totalTokens')}}
    }
    const probe=remaining.get(action)
    if(!probe||rounds.length>=3)throw new JointStopped('所请求的证据不存在或已核对，已停止补查')
    remaining.delete(action)
    facts.push(probe.fact)
    rounds.push(probe.turn)
  }
  throw new JointStopped('已达到证据核对上限')
}
