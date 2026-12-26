import { randomUUID } from 'node:crypto'
import { basename, dirname, extname, normalize } from 'node:path'
import type { Evidence, PermissionPreview, Sample } from '../../shared/v2/case'
import type { NativeModule } from '../../shared/v2/native'
import { importantModules, reusableRoots } from '../../shared/v2/symbols'
import type { RootSelection } from '../../shared/v2/desktop'
import { type Consent } from './agent'
import { type Collector, type Progress, type SymbolPaths } from './collector'
import { filePath, localTarget } from './files'
import { canonicalGuid, validAge } from './symbol-source/identity'
import { kernelImageKey, pdbKey } from './symbol-source/requests'
import {
  fetchPublicKernelImage, fetchPublicSymbols, planModuleSymbols, resolvePublicKernelImage, verifyPdb,
  type PdbVerification, type PublicKernelImageRequest, type PublicSymbolRequest
} from './symbol-source'

export { importantModules }

type PublicApproval =
  | {purpose:'metadata'|'kernel'; input:PublicKernelImageRequest}
  | {purpose:'pdb'; input:PublicSymbolRequest[]}

/** 仅展示已纳入计划的公开字段。下载端仍独立核对标识，不接受预览中的路径。 */
export function publicSymbolPreview(action:PublicApproval):Pick<PermissionPreview,'kind'|'title'|'detail'|'payload'|'symbolAction'> {
  const payload=JSON.stringify(action.input,null,2)
  const path=(name:string,key:string)=>name+'/'+key+'/'+name
  if(action.purpose==='pdb')return {
    kind:'pdb',title:'核准公共 PDB 下载',payload,
    detail:'先核验缓存，未命中时按 PDB 文件名、GUID 与 Age 向微软下载。moduleName 仅供本机对照。私有目录、转储和调试日志不会发送。完整映像另行授权。',
    symbolAction:{purpose:'pdb',paths:action.input.map(item=>path(item.pdbName,pdbKey(item)))}
  }
  const metadata=action.purpose==='metadata'
  return {
    kind:'image',title:metadata?'查找公开内核的 PDB 标识':'缓存完整内核映像以匹配小型转储',payload,
    detail:metadata
      ?'此转储缺少 CodeView 标识。仅分段读取微软公开映像的标头、调试目录与身份记录，可能暴露系统构建信息。下载 PDB 和缓存完整映像均需另行授权。'
      :'DbgEng 需要同版 PE 才能加载这份 PDB。先核验缓存，未命中时下载完整映像。校验时间戳、映像大小、校验和与符号身份。仅作本地调试数据，不会执行。',
    symbolAction:{purpose:action.purpose,paths:[path(action.input.moduleName,kernelImageKey(action.input))]}
  }
}

const sameName=(x?:string,y?:string)=>!!x&&!!y&&x.toLowerCase()===y.toLowerCase()
type PdbTarget=NativeModule & {pdbName:string;pdbGuid:string;pdbAge:number}
type PdbCheck={target:PdbTarget;entry:Evidence}
function knownPdb(m:NativeModule):m is PdbTarget {
  return m.loaded&&m.symbolState!=='no_identity'&&!!m.pdbName&&!!canonicalGuid(m.pdbGuid??'')&&validAge(m.pdbAge??0)
}
function receipt(row:Evidence,ok=false) {
  return {ok,coverage:row.coverage,ref:row.id,detail:row.detail+' · '+row.id}
}

export class SymbolManagement {
  constructor(private collector:Collector,private cacheDir:string,private consent:Consent,private progress:Progress) {}
  private validate(s:Sample) {
    if(this.collector.file.replay)throw new Error('教学快照没有可绑定的转储。请在本机案件配置符号。')
    if(!s.open)throw new Error('请先打开转储')
  }
  async configure(s:Sample,paths:string[],signal:AbortSignal,reason:string,specific:string[]=[],
    cache:Omit<SymbolPaths,'roots'>=s){
    const selection=[...new Set([...specific,...importantModules(s)])]
    await this.collector.resymbol(s,selection,signal,reason,
      {roots:paths,publicSymbols:cache.publicSymbols,publicRoots:cache.publicRoots})
  }
  async reuse(s:Sample,r:RootSelection,signal:AbortSignal) {
    const selected=()=>{
      signal.throwIfAborted()
      this.validate(s)
      const {file}=this.collector
      if(file.lab||file.id!==r.caseId||!file.samples.includes(s)||r.sample!==s.id||s.epoch!==r.epoch)
        throw new Error('样本或符号目录已变更，请重新选择目录')
      if(s.roots.length>=20)throw new Error('每个样本最多配置 20 个私有符号目录')
      const item=reusableRoots(file.samples,s).find(x=>x.source===r.source&&x.sourceEpoch===r.sourceEpoch&&x.index===r.index)
      if(!item)throw new Error('目录已添加或来源已变更，请重新选择目录')
      return item.path
    }
    const path=selected()
    const label='样本 '+r.source+' · 第 '+r.sourceEpoch+' 代 · 目录 '+(r.index+1)
    const preview={id:randomUUID(),kind:'localRoot' as const,title:'为样本 '+s.id+' 复用本机目录',
      destination:label,symbolScope:{target:s.id,epoch:s.epoch},payload:path,
      detail:'将此目录加入样本 '+s.id+' 的首位并重载关键模块。每个样本独立授权，今后移除其中一处不会同步移除其他样本的目录。此操作不联网。'}
    if(!await this.consent(preview,signal))return
    if(selected()!==path)throw new Error('原目录已改变，请重新选择')
    const journal=this.collector.journal
    const approval=journal.add(s.id,{op:'root-consent',title:'授权使用同案本机目录',source:'symbols',
      coverage:'complete',detail:label+'。仅记录授权，实际加载情况见后续符号记录。'},{...r,path})
    journal.save()
    await this.configure(s,[path,...s.roots],signal,'复用样本 '+r.source+' 的本机符号目录 · '+approval.id)
    return {detail:'已为样本 '+s.id+' 添加本机目录并重载，请核对实际匹配结果。'}
  }
  async includePdb(s:Sample,path:string,signal:AbortSignal) {
    this.validate(s)
    signal.throwIfAborted()
    const journal=this.collector.journal
    const refuse=(status:string,detail:string,name?:string)=>receipt(journal.add(s.id,{
      op:'verify',title:'未采用所选 PDB',source:'symbols',coverage:'failed',detail:detail+' 本次未加入目录。'
    },{status,name,detail}))
    if(s.symbolSnapshot)return refuse('historical','当前仅保留历史视图，请先按现有授权重载或显式添加目录。')
    let checked:string
    try { checked=filePath(path,true) }
    catch { return refuse('invalid_path','请选择本机固定磁盘上的常规 PDB 文件。') }
    if(extname(checked).toLowerCase()!=='.pdb')return refuse('invalid_extension','仅接受 PDB 文件。')
    // 私有 PDB 的名称可以不同于驱动名。只使用已知的预期 CodeView 身份，不用同名映像或历史候选反推。
    const name=basename(checked)
    const targets=s.modules.filter(knownPdb).filter(m=>sameName(m.pdbName,name))
    if(!targets.length) {
      const unknown=!s.modules.some(knownPdb)||s.modules.some(m=>m.loaded&&sameName(m.pdbName,name))
      const why=unknown?'缺少可核对的预期 PDB 名称、GUID 或 Age。':'文件名与已加载模块的已知 PDB 名称不符。'
      return refuse(unknown?'no_identity':'name_mismatch',why+'请选择原名的匹配 PDB，或用“添加目录”提供同构建映像和符号。',name)
    }
    try { await localTarget(checked,'file') }
    catch(error) {
      const reason=error instanceof Error&&!('code' in error)?error.message:'无法核实文件，请确认本机文件仍可读。'
      return refuse('unavailable',reason,name)
    }
    const results=new Map<string,PdbVerification>()
    const attempts:PdbCheck[]=[]
    for(const m of targets) {
      signal.throwIfAborted()
      const key=canonicalGuid(m.pdbGuid)+'/'+m.pdbAge
      const status=results.get(key)??await verifyPdb(checked,m.pdbGuid,m.pdbAge)
      results.set(key,status)
      const text={matched:'标识一致，等待重载验证',mismatch:'GUID 或 Age 不符，未采用',invalid:'文件格式不支持',failed:'读取失败','too-large':'超过单文件限制'}[status]
      const e=journal.add(s.id,{op:'verify',title:'候选 PDB 核验',detail:m.name+' · '+text,
        source:'symbols',coverage:status==='matched'?'complete':'failed'},
        {module:m.name,moduleId:m.id,pdb:checked,guid:m.pdbGuid,age:m.pdbAge,expectedFrom:m.expectedFrom,status})
      s.symbols.push({at:e.at,moduleId:m.id,before:m,ref:e.id,status:text,detail:e.detail})
      attempts.push({target:m,entry:e})
    }
    signal.throwIfAborted()
    const matches=attempts.filter(x=>x.entry.coverage==='complete')
    if(!matches.length)return receipt(attempts.at(-1)!.entry)
    const states=[...results.values()]
    if(states.filter(v=>v==='matched').length!==1||states.some(v=>v!=='matched'&&v!=='mismatch'))
      return refuse('inconsistent','多次读取返回了不一致的文件身份，请确认文件稳定后重试。',name)
    const start=journal.file.evidence.length
    try {
      await this.configure(s,[dirname(checked),...s.roots],signal,'加入已核验 PDB 的父目录',matches.map(x=>x.target.id))
    }catch(error){
      const rollback=journal.file.evidence.slice(start).find(e=>e.target===s.id&&e.op==='symbol-rollback')
      if(rollback)return receipt(rollback)
      throw error
    }
    return this.loadedPdb(s,checked,attempts,start)
  }
  // 文件身份通过只允许进入重载阶段。实际命中必须由本次重载的引擎路径和独立核实的身份共同支持。
  private loadedPdb(s:Sample,checked:string,attempts:PdbCheck[],start:number) {
    const journal=this.collector.journal
    const loaded=new Map(s.modules.map(m=>[m.id,m]))
    const reloads=new Set(journal.file.evidence.slice(start).filter(e=>e.target===s.id&&e.epoch===s.epoch&&
      e.source==='dbgeng'&&e.op==='reload'&&(e.coverage==='complete'||e.coverage==='partial')).map(e=>e.id))
    const checks=attempts.map(({target,entry})=>{
      const refs={moduleId:target.id,verifyRef:entry.id}
      if(entry.coverage!=='complete')return {...refs,status:'rejected'}
      const m=loaded.get(target.id), reloadRef=s.moduleRefs[target.id]
      const guid=canonicalGuid(target.pdbGuid)
      const matched=reloadRef&&reloads.has(reloadRef)&&m&&knownPdb(m)&&m.symbolState==='matched'&&
        sameName(m.pdbName,target.pdbName)&&canonicalGuid(m.pdbGuid)===guid&&m.pdbAge===target.pdbAge&&
        canonicalGuid(m.actualPdbGuid??'')===guid&&m.actualPdbAge===target.pdbAge
      const status=!matched||!m.pdbPath?'unconfirmed':sameName(normalize(m.pdbPath),checked)?'selected':'other'
      return {...refs,reloadRef,status,pdbPath:m?.pdbPath}
    })
    const used=checks.filter(x=>x.status==='selected').length
    const detail=['文件通过核验，父目录已纳入本样本的搜索范围。',
      used?used+' 个模块已加载所选 PDB。':'',
      checks.some(x=>x.status==='rejected')?'另有同名目标的身份不匹配。':'',
      checks.some(x=>x.status==='other')?'有模块实际使用了其他路径下的匹配 PDB。':'',
      checks.some(x=>x.status==='unconfirmed')?'未确认所选文件对相关模块生效，请核对同构建映像、DIA 和重载记录。':''].join('')
    return receipt(journal.add(s.id,{op:'pdb-selection',title:'核对所选 PDB 的实际加载结果',source:'symbols',
      coverage:used===checks.length?'complete':'partial',detail},{selected:checked,checks}),used>0)
  }
  async public(s:Sample,signal:AbortSignal) {
    this.validate(s)
    if(s.moduleCoverage!=='complete')throw new Error('模块清单不完整，暂不从此快照生成联网标识')
    const plan=planModuleSymbols(s.modules)
    if(!plan.kernel&&!plan.symbols.length)throw new Error('没有可安全查询的未匹配公开标识。可指定本地 PDB 与相应映像目录。')
    const initial=s.epoch
    const target=s.id
    const journal=this.collector.journal
    const caseId=journal.file.id
    const original=JSON.stringify(plan)
    const destination='https://msdl.microsoft.com/download/symbols/ · 微软只读 Blob'
    const confirm=async(action:PublicApproval)=>{
      const approval={id:randomUUID(),...publicSymbolPreview(action),destination,
        symbolScope:{target,epoch:initial}}
      const result=await this.consent({...approval},signal)
      signal.throwIfAborted()
      if(initial!==s.epoch||caseId!==this.collector.file.id||this.collector.file.samples.find(m=>m.id===target)!==s||
        s.moduleCoverage!=='complete'||JSON.stringify(planModuleSymbols(s.modules))!==original)throw new Error('样本已变更，请重新核验')
      if(!result)return
      await localTarget(this.cacheDir,'directory-or-new')
      signal.throwIfAborted()
      // 先保存用户实际看到的范围。结果另记，不能把批准、命中缓存或中断当作成功外发。
      const approvalEntry=journal.add(target,{op:'symbol-consent',title:'已授权 · '+approval.title,source:'symbols',coverage:'complete',
        detail:'本次范围已记录，实际访问情况见关联结果。缺少回执时发送状态未知。'},
        {caseId,target,epoch:initial,approved:true,preview:approval})
      journal.save()
      signal.throwIfAborted()
      return approvalEntry.id
    }
    const record=<T extends {status:string}>(approvalRef:string,name:string,detail:string,ok:boolean,raw:T)=>{
      journal.add(s.id,{op:'symbols',title:name,detail:approvalRef+' · '+detail,source:'symbols',
        coverage:ok?'complete':raw.status==='cancelled'?'cancelled':'failed'},{approvalRef,...raw})
      journal.save()
    }
    let kernelPdb:PublicSymbolRequest|undefined
    if(plan.kernel){
      const authorization=await confirm({purpose:'metadata',input:plan.kernel})
      if(authorization){
        this.progress({target,label:'核对公开内核映像标识'})
        const resolved=await resolvePublicKernelImage(plan.kernel,{approved:true,signal})
        record(authorization,'微软内核标识查询',resolved.detail,resolved.status==='resolved',{...resolved,input:plan.kernel})
        signal.throwIfAborted()
        kernelPdb=resolved.request
      }
    }
    const requests=kernelPdb?[kernelPdb,...plan.symbols]:plan.symbols
    if(!requests.length)return '未取得可下载标识，请查看符号记录或指定本地文件。'
    const pdbApproval=await confirm({purpose:'pdb',input:requests})
    if(!pdbApproval)return '未向微软发起 PDB 请求。'
    const options={cacheDir:this.cacheDir,approved:true,signal}
    const reply=await fetchPublicSymbols(requests,{...options,onProgress:result=>{
      record(pdbApproval,'公共符号 · '+result.pdbName,result.detail,!!result.path,result)
      this.progress({target,label:'核实 '+result.pdbName})
    }})
    signal.throwIfAborted()
    const accepted=reply.filter(r=>!!r.path)
    if(!accepted.length)throw new Error('没有通过身份核验的公共符号。请查看调试记录中的失败原因。')
    if(plan.kernel&&kernelPdb&&accepted.some(p=>p.pdbName===kernelPdb.pdbName)){
      const peApproval=await confirm({purpose:'kernel',input:plan.kernel})
      if(peApproval){
        this.progress({target,label:'核对内核映像与符号配对'})
        const image=await fetchPublicKernelImage(plan.kernel,kernelPdb,options)
        record(peApproval,'公开内核 PE 核验',image.detail,!!image.path,{...image,input:plan.kernel})
      }
    }
    signal.throwIfAborted()
    const ids=s.modules.filter(m=>m.loaded&&accepted.some(r=>sameName(m.name,r.moduleName)||sameName(m.pdbName,r.pdbName))).map(m=>m.id)
    await this.configure(s,s.roots,signal,'使用已核验的微软公共缓存',ids,{publicSymbols:true,publicRoots:[this.cacheDir]})
    const matched=s.modules.filter(m=>m.symbolState==='matched').length
    return '通过核验的 PDB '+accepted.length+' 份 · 当前样本已匹配 '+matched+' 个模块，具体来源见符号中心。'
  }
}
