import type { Action, AskScope, Coverage, Experiment, GrantInput, ManualEntry, Replay, Snapshot, Strategy, Target } from './case'
import type { ModelSettings, SaveModelSettings } from './model'
import type { LabId } from './lab'

export interface ReportOptions {names?:boolean;versions?:boolean;notes?:boolean}
export interface ReportPreview {html:string;summary:string;version:number;token:string}
export type InvestigationInput={scope:AskScope;goal:string;method:'local'|'model';strategy:Strategy;grant?:GrantInput}
export type TrialInput=Omit<Experiment,'id'|'ref'|'at'>
// 历史记录仍可含 unknown。新标注只能给出方向，撤回必须明确指向被取代的记录。
export type ManualInput=Omit<ManualEntry,'state'>&{state?:Exclude<ManualEntry['state'],'unknown'>}
/** 只引用当前案内已授权的本地目录，不接受任意文件路径或公共缓存。 */
export type RootSelection={
  op:'reuseRoot';caseId:string;sample:Target;source:Target;index:number;sourceEpoch:number;epoch:number
}
export type Request =
  | RootSelection
  | {op:'demo';branch:Replay}
  | {op:'labSample';scenario?:LabId}
  | {op:'pick';append:boolean}
  | {op:'open'|'remove';id:string}
  | {op:'rename';title:string}
  | {op:'home'|'cancel'|'dismiss'|'probe'|'revoke'|'license'}
  | {op:'consent';id:string;allow:boolean}
  | {op:'configure';profile:SaveModelSettings}
  | {op:'ask';input:InvestigationInput}
  | {op:'manual';entry:ManualInput}
  | {op:'withdrawHandoff';caseId:string;sample:Target;ref:string}
  | {op:'trial';entry:TrialInput}
  | {op:'tool';action:Action}
  | {op:'addRoot'|'addPdb'|'download'|'retry'|'fingerprint'|'relink'|'locate';sample:Target}
  | {op:'cache';sample:Target;enabled:boolean}
  | {op:'removeRoot';sample:Target;index:number}
  | {op:'reload';sample:Target;moduleId?:string}
  | {op:'export'|'copy';caseId:string;token:string}
  | {op:'enhance';source:'download'|'file'}
/** 手动调试有记录时保留其编号。只有完整或部分取到数据的工具结果可用于切换目标。 */
export type CommandResult={ok:boolean;detail?:string;ref?:string;coverage?:Coverage}
export type Viewport='minimize'|'maximize'|'close'
export interface Desktop {
  snapshot:()=>Promise<Snapshot>
  subscribe:(listener:(state:Snapshot)=>void)=>()=>void
  send:(request:Request)=>Promise<CommandResult>
  drop:(files:File[],append:boolean)=>Promise<CommandResult>
  raw:(caseId:string,ref:string)=>Promise<string>
  report:(caseId:string,options:ReportOptions)=>Promise<ReportPreview>
  settings:()=>Promise<ModelSettings>
  window:(action:Viewport)=>void
}
declare global {
  interface Window { kda:Desktop }
}
