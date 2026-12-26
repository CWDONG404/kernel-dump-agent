import type { NativeFault, NativeLookup, NativeModule, NativeOpen, NativePower, NativeStack, NativeThreads } from './native'
import type { ModelReceipt, ModelRequestPreview } from './model'
import type { LabId, LabRole } from './lab'

export const targets = ['A','B','C'] as const
export type Target = typeof targets[number]
export type Scope = Target | 'all'
// 调查可选一对样本。证据、人工标记、复测和图谱仍沿用各自的原始归属。
export const pairScopes = ['AB','AC','BC'] as const
export const askScopes = ['all',...targets,...pairScopes] as const
export type AskScope = typeof askScopes[number]
const scopeTargets:Record<AskScope,readonly Target[]>={
  all:targets,A:['A'],B:['B'],C:['C'],AB:['A','B'],AC:['A','C'],BC:['B','C']
}
/** all 返回所有可能的编号。实际调查与授权还要同案件中现有的样本取交集。 */
export function askTargets(scope:AskScope):readonly Target[] {
  return Object.hasOwn(scopeTargets,scope)?scopeTargets[scope]:[]
}
export function scopeLabel(scope:AskScope):string {
  const ids=askTargets(scope)
  return scope==='all'?'全案':ids.length===1?'样本 '+ids[0]:ids.join(' / ')||'未分配'
}
export type EvidenceSource = 'dbgeng' | 'replay' | 'manual' | 'file' | 'symbols' | 'model'
export type Coverage = 'complete'|'partial'|'absent'|'failed'|'cancelled'
export interface Evidence {
  id:string
  target:Scope
  op:string
  /** fault / power 实际读取的细节级别。采集后固定，独立于随调试实例失效的动作缓存。 */
  readonly queryDetail?:'basic'|'operation'
  /** 本机线程查询的实际目标，记录尝试进度，不作为可复用的成功结果。 */
  threadProbe?:{generation:number;threadId:string}|{generation:number;offset:number}
  title:string
  detail:string
  at:string
  epoch:number
  source:EvidenceSource
  coverage:Coverage
  elapsedMs:number
  bytes:number
  digest:string
  instance?:string
  purpose?:string
  replaces?:string
}
export interface FileInfo {
  lab?:LabRole
  path:string
  name:string
  bytes:number
  modified:number
  stamp:string
  sha256:string
}
export interface Measure<T> { ref:string; value:T }
export type Disposition = 'queued'|'forwarded'|'unknown'
// 地址和层号仅用于在同一份转储内复核人工记录，绝不能跨样本比较或直接发送。
export interface HandoffBinding {
  moduleId:string
  slot:number
  irp:string
  device:string
  major:number
  minor:number
}
export interface Waiting {
  state:Disposition
  phase:string
  thread?:string
  basis:string
  owner?:string
  binding?:HandoffBinding
  origin:'replay'|'manual'
}
export type Replay = 'counterexample'|'similar'|'partial'
export interface SymbolCheck {
  at:string
  moduleId:string
  ref:string
  before?:NativeModule
  after?:NativeModule
  status:string
  detail:string
}
export interface Sample {
  id:Target
  file:FileInfo
  epoch:number
  status:'opening'|'ready'|'partial'|'failed'|'cancelled'
  /** 本次初查或重载中的缺口。追加问答、指纹和历史尝试都不回写这个列表。 */
  coverageRefs?:string[]
  error?:string
  open?:Measure<NativeOpen>
  fault?:Measure<NativeFault>
  modules:NativeModule[]
  moduleRefs:Record<string,string>
  moduleCount?:number
  moduleCoverage?:Coverage
  stacks:Measure<NativeStack>[]
  power?:Measure<NativePower>
  threads?:Measure<NativeThreads>
  threadRefs?:Record<string,string>
  threadInstance?:string
  // 同一符号代内也可能重启调试进程，原生 t0 等编号只能在签发它的实例使用。
  threadGeneration?:number
  waits?:Measure<Waiting>
  symbols:SymbolCheck[]
  lookups:Measure<NativeLookup>[]
  roots:string[]
  publicSymbols:boolean
  publicRoots?:string[]
  // 用户已撤回符号目录，但按新范围重建未完成。旧证据可查，不能继续依赖旧视图执行调查。
  symbolSnapshot?:{ref:string;reason:string}
  // 优先级、去重只在本样本的同一符号代内生效。
  actions:Record<string,string>
}
export type Role = 'site'|'request'|'participant'|'observer'|'possibleVictim'
export type Strength = 'direct'|'linked'|'limited'|'conflict'
export interface Candidate {
  name:string
  moduleId?:string
  version?:string
  role:Role
  level:Strength
  reason:string
  against:string
  next:string
  refs:string[]
}
export interface Finding {
  target:Target
  code:string
  name:string
  headline:string
  summary:string
  location:string
  level:Strength
  candidates:Candidate[]
  gaps:string[]
  next:string
  refs:string[]
}
export type PairKind = 'duplicate'|'similar'|'joint'|'separate'|'unknown'
export interface Pair {
  left:Target
  right:Target
  kind:PairKind
  reason:string
  common:string[]
  conflicts:string[]
  missing:string[]
  refs:string[]
  next:string
}
export interface Judgment {
  version:number
  /** 该版形成时的追加式记录数。旧版没有边界时只对比引用，不按时间猜测。 */
  evidenceCount?:number
  at:string
  trigger:string
  changes:string[]
  findings:Finding[]
  pairs:Pair[]
}
export interface Hypothesis {
  id:string
  /** 仅用于本机显示两次独立核对。不携带可跨机器解释的绝对内核地址。 */
  position?:{anchor:Target;peer:Target;kind:'low'|'image';rva:string;predicted:string;faultRefs:[string,string]}
  title:string
  prediction:string
  verdict:'open'|'supported'|'challenged'|'blocked'
  support:string[]
  against:string[]
  next:string
}
export type Strategy = 'D3'|'B+'
export type InvestigationAction = 'threads'|'stack'|'fault'|'power'|'powerDetails'|'faultDetails'|'module'|'exception'|'lookup'|'wait'
export interface Action {
  sample:Target
  op:InvestigationAction
  threadId?:string
  moduleId?:string
  name?:string
  field?:string
  kind?:NativeLookup['kind']
  offset?:number
}
export interface Step {
  sample:AskScope
  title:string
  purpose:string
  outcome:string
  source:'existing'|'new'|'model'|'denied'|'replay'
  refs:string[]
  ms:number
  action?:Action
}
export interface ModelCheck {
  sample:Target
  ref:string
  observation:string
  cited:boolean
  mismatch:boolean
}
export interface Turn {
  id:string
  at:string
  goal:string
  scope:AskScope
  method:'local'|'model'
  strategy:Strategy
  startVersion:number
  endVersion:number
  hypotheses:Hypothesis[]
  steps:Step[]
  answer:string
  refs:string[]
  stop:string
  modelName?:string
  calls:number
  actions:number
  elapsedMs:number
  modelNote?:string
  modelRefs?:string[]
  localRefs?:string[]
  positionGap?:{anchor:Target;ref:string;reason:'noMapping'|'ambiguous'|'noMatch'}
  modelChecks?:ModelCheck[]
  plan?:string[]
  bytes?:number
}
export interface Experiment {
  id:string
  at:string
  build:string
  scene:string
  runs:number
  outcome:'pass'|'crash'|'notReached'|'missing'
  note:string
  target:Scope
  ref:string
}
export interface ManualEntry {
  sample:Target
  title:string
  text:string
  state?:Disposition
  phase?:string
  moduleId?:string
}
// 新增默认外发字段时提升版本，历史案件需重新核准。密钥配置独立保留。
export const projectionVersion = 2
export interface Grant {
  projection?:number
  configId:string
  provider:string
  endpoint:string
  model:string
  scope:Target[]
  fields:GrantFields
  created:string
  expires:string
  remaining:number
  byteBalance:number
  pause:boolean
}
export type GrantFields = { names:boolean; versions:boolean; question:boolean }
export type GrantInput = { fields:GrantFields; requests:number; bytes:number; pause:boolean }
export interface SendRecord {
  ref:string
  request:Omit<ModelRequestPreview,'body'>
  receipt?:ModelReceipt
  status:'sending'|'unknown'|'completed'|'failed'|'cancelled'
  sentAt:string
}
export interface CaseFile {
  schema:2
  id:string
  title:string
  created:string
  updated:string
  samples:Sample[]
  evidence:Evidence[]
  judgments:Judgment[]
  turns:Turn[]
  experiments:Experiment[]
  replay?:Replay
  lab?:LabId
  grant?:Grant
  sends:SendRecord[]
  notices:string[]
}
export interface IndexRow {
  id:string
  title:string
  updated:string
  replay?:Replay
  lab?:LabId
  codes:string[]
  count:number
  version:number
  summary:string
}
export interface Activity {
  label:string
  target:AskScope
  at:string
  done?:number
  total?:number
}
export interface PermissionPreview {
  id:string
  kind:'model'|'pdb'|'image'|'enhancement'|'probe'|'localRoot'
  title:string
  detail:string
  payload:string
  destination:string
  budget?:string
  symbolScope?:{target:Target;epoch:number}
  /** 供本机显示和授权回执使用。这里只列初始请求的相对路径，不包括下载服务的重定向参数。 */
  symbolAction?:{purpose:'metadata'|'pdb'|'kernel';paths:string[]}
  // 仅用于渲染授权边界。主进程持有实际额度，客户端只回传预览编号和是否同意。
  modelPolicy?:{
    fresh:boolean
    replacing:boolean
    pause:boolean
    question:boolean
    requests:number
    byteBalance:number
    bytes:number
    mode:ModelRequestPreview['mode']
    outputTokens?:number
    hours:number
    expires?:string
    previous?:{requests:number; bytes:number}
  }
}
export interface Snapshot {
  file:CaseFile|null
  history:IndexRow[]
  locked:number
  temporary:boolean
  task?:Activity
  preview?:PermissionPreview
  draft?:Turn
  error?:string
  importIssue?:boolean
  engine:boolean
  dia:boolean
  engineIssue?:string
  early?:Finding[]
}
export const pairNames:Record<PairKind,string> = { duplicate:'文件完全重复', similar:'异常特征相似',joint:'疑似共同机制',separate:'存在反例 · 分查',unknown:'证据不足' }
export const strengthNames:Record<Strength,string> = {direct:'位置已核实',linked:'关联线索',limited:'证据有限',conflict:'记录冲突'}
export const roleNames:Record<Role,string> = {site:'故障位置',request:'请求经过',participant:'栈内参与',observer:'系统路径',possibleVictim:'可能受影响'}
export const coverageNames:Record<Coverage,string> = {complete:'范围完整',partial:'部分可读',absent:'未取得数据',failed:'失败',cancelled:'中断'}
export const symbolNames:Record<NativeModule['symbolState'],string> = {
  not_attempted:'未尝试',deferred:'延迟加载',no_identity:'缺目标标识',not_found:'未找到',mismatch:'标识不符',exports:'仅导出',
  matched:'已匹配',unverified:'未独立核实',error:'加载失败',unloaded:'已卸载'
}
export const actionNames:Record<InvestigationAction,string> = {
  threads:'枚举线程',stack:'读取线程栈',fault:'核验异常现场',power:'追查电源请求',
  powerDetails:'核对电源操作与线程状态',faultDetails:'核对访问目标与保存范围',
  module:'核对模块',exception:'展开异常上下文',lookup:'查询符号',wait:'查找队列与交接记录'
}
export const current = (file:CaseFile) => file.judgments.at(-1)
export const stopCode = (n:number) => '0x'+n.toString(16).toUpperCase()
export const displayAddress = (value?:string) => value ? value.replace(/^0x0+(?=[0-9a-f])/i,'0x') : '—'
export const unique = (xs:(string|undefined|null)[]) => [...new Set(xs.filter((x):x is string=>!!x))]
export const sourceNames:Record<EvidenceSource,string> = {dbgeng:'DbgEng',replay:'合成回放',manual:'人工补充',file:'文件核验',symbols:'符号核验',model:'发送记录'}
export function formatSize(n:number) {
  if (!n) return '0 B'
  const i = Math.max(0,Math.min(4,Math.floor(Math.log(n)/Math.log(1024))))
  return (n/(1024**i)).toFixed(i>0?1:0)+' '+['B','KB','MB','GB','TB'][i]
}

/** 随机案件 ID 的可读前缀，用于粘贴摘要、报告和本机历史的对应。不能用作授权或唯一性判断。 */
export function handoffId(id:string):string | undefined {
  if (!/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(id)) return undefined
  return 'KDA-' + id.slice(0,13).replace('-','').toUpperCase()
}
