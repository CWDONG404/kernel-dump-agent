import { randomUUID } from 'node:crypto'
import { basename, dirname, extname } from 'node:path'
import type { Sample } from '../../shared/v2/case'
import { type Consent } from './agent'
import { type Collector, type Progress } from './collector'
import { filePath, localDirectory, localTarget } from './files'
import { folded } from './judgment'
import {
  fetchPublicKernelImage, fetchPublicSymbols, planModuleSymbols, resolvePublicKernelImage, verifyPdb,
  type PublicSymbolRequest
} from './symbol-source'

export function importantModules(s:Sample) {
  const ids=[s.modules.find(m=>m.loaded&&/^(nt|ntoskrnl|ntkrnlmp)$/.test(folded(m.name)))?.id,s.fault?.value.moduleId,
    ...s.power?.value.layers.map(l=>l.moduleId)??[],...s.stacks.flatMap(st=>st.value.frames.slice(0,8).map(f=>f.moduleId))]
  return [...new Set(ids.filter((id):id is string=>!!id&&s.modules.some(m=>m.id===id&&m.loaded)))].slice(0,12)
}

const uniquePaths=(paths:string[])=>[...new Map(paths.map(p=>[p.toLowerCase(),p])).values()]
const sameName=(x?:string,y?:string)=>!!x&&!!y&&x.toLowerCase()===y.toLowerCase()
export class SymbolManagement {
  constructor(private collector:Collector,private cacheDir:string,private consent:Consent,private progress:Progress) {}
  private validate(s:Sample) {
    if(this.collector.file.replay)throw new Error('教学快照没有可绑定的转储。请在本机案件配置符号。')
    if(!s.open)throw new Error('请先打开转储')
  }
  async configure(s:Sample,paths:string[],signal:AbortSignal,reason:string,specific:string[]=[]){
    this.validate(s)
    const canonical=uniquePaths(await Promise.all(paths.map(localDirectory)))
    if(canonical.length>20)throw new Error('每个样本最多配置 20 个私有符号目录')
    if(canonical.some(p=>p.length<=3))throw new Error('请使用具体子目录，不允许把整个磁盘加入符号路径')
    const before=[...s.roots]
    s.roots=canonical
    this.collector.journal.add(s.id,{title:reason,detail:'私有目录 '+s.roots.length+' 处 · '+(s.publicSymbols?'已启用核验缓存':'仅本地指定目录'),op:'paths',source:'symbols',coverage:'complete'},
      {before,after:s.roots,cache:s.publicSymbols?s.publicRoots:[]})
    const selection=[...new Set([...specific,...importantModules(s)])]
    await this.collector.resymbol(s,selection,signal,reason)
  }
  async includePdb(s:Sample,path:string,signal:AbortSignal) {
    this.validate(s)
    const checked=filePath(path,true)
    if(extname(checked).toLowerCase()!=='.pdb')throw new Error('仅接受 PDB 文件')
    await localTarget(checked,'file')
    signal.throwIfAborted()
    const targets=s.modules.filter(m=>m.loaded&&sameName(m.pdbName,basename(checked)))
    const ids:string[]=[]
    for(const m of targets) {
      if(!m.pdbGuid||m.pdbAge===undefined)continue
      const status=await verifyPdb(checked,m.pdbGuid,m.pdbAge)
      const text={matched:'标识一致，等待重载验证',mismatch:'标识不符，未采用',invalid:'格式不支持',failed:'读取失败','too-large':'超过单文件限制'}[status]
      const e=this.collector.journal.add(s.id,{op:'verify',title:'候选 PDB 核验',detail:m.name+' · '+text,
        source:'symbols',coverage:status==='matched'?'complete':'failed'},{module:m.name,pdb:checked,guid:m.pdbGuid,age:m.pdbAge,status})
      s.symbols.push({at:e.at,moduleId:m.id,before:m,ref:e.id,status:text,detail:e.detail})
      if(status==='matched')ids.push(m.id)
    }
    if(!ids.length&&targets.some(m=>m.pdbGuid&&m.pdbAge!==undefined))throw new Error('PDB 未通过核验，原符号环境保持不变。请查看核验记录。')
    if(!targets.length){
      const key=folded(basename(checked,'.pdb'))
      ids.push(...s.modules.filter(m=>m.loaded&&folded(m.name)===key).map(m=>m.id))
    }
    await this.configure(s,[dirname(checked),...s.roots],signal,'加入所选 PDB 的父目录',ids)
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
    const confirm=async(kind:'pdb'|'image',title:string,detail:string,payload:unknown)=>{
      const approval={id:randomUUID(),kind,title,destination,payload:JSON.stringify(payload,null,2),detail}
      const result=await this.consent({...approval},signal)
      signal.throwIfAborted()
      if(initial!==s.epoch||caseId!==this.collector.file.id||this.collector.file.samples.find(m=>m.id===target)!==s||
        s.moduleCoverage!=='complete'||JSON.stringify(planModuleSymbols(s.modules))!==original)throw new Error('样本已变更，请重新核验')
      if(!result)return
      await localTarget(this.cacheDir,'directory-or-new')
      signal.throwIfAborted()
      // 先保存用户实际看到的范围。结果另记，不能把批准、命中缓存或中断当作成功外发。
      const approvalEntry=journal.add(target,{op:'symbol-consent',title:'已授权 · '+title,source:'symbols',coverage:'complete',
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
      const authorization=await confirm('image','查找公开内核的 PDB 标识','此转储缺少 CodeView 标识。向微软查询映像头、调试目录与身份区间，可能暴露系统构建信息。',plan.kernel)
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
    const pdbApproval=await confirm('pdb','核准公共符号查询','先检查本机缓存。未命中时仅以所列标识向微软查询，私有目录、转储和调试日志不会发送。',requests)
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
      const peApproval=await confirm('image','缓存完整内核映像以匹配小型转储','DbgEng 需要同版 PE 才能加载这份 PDB。仅作本地调试数据，校验时间戳、映像大小、校验和与符号身份。不会执行它。',plan.kernel)
      if(peApproval){
        this.progress({target,label:'核对内核映像与符号配对'})
        const image=await fetchPublicKernelImage(plan.kernel,kernelPdb,options)
        record(peApproval,'公开内核 PE 核验',image.detail,!!image.path,{...image,input:plan.kernel})
      }
    }
    signal.throwIfAborted()
    s.publicSymbols=true
    s.publicRoots=[this.cacheDir]
    const ids=s.modules.filter(m=>m.loaded&&accepted.some(r=>sameName(m.name,r.moduleName)||sameName(m.pdbName,r.pdbName))).map(m=>m.id)
    await this.configure(s,s.roots,signal,'使用已核验的微软公共缓存',ids)
    const matched=s.modules.filter(m=>m.symbolState==='matched').length
    return '通过核验的 PDB '+accepted.length+' 份 · 当前样本已匹配 '+matched+' 个模块，具体来源见符号中心。'
  }
}
