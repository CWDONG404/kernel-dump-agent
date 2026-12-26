import { randomUUID } from 'node:crypto'
import { current, stopCode, targets, type CaseFile, type Evidence, type FileInfo, type IndexRow, type Replay, type Sample, type Scope, type Target } from '../../shared/v2/case'
import { receipt, type Vault } from './vault'
import { labSpecs } from '../../shared/v2/lab'

export function newCase(title:string,replay?:Replay):CaseFile {
  const at=new Date().toISOString()
  return {schema:2,id:randomUUID(),title,created:at,updated:at,replay,samples:[],evidence:[],judgments:[],turns:[],experiments:[],sends:[],notices:[]}
}

export function summary(file:CaseFile):IndexRow {
  const judgment=current(file)
  return {id:file.id,title:file.title,updated:file.updated,replay:file.replay,lab:file.lab,codes:file.samples.map(s=>s.open?stopCode(s.open.value.code):'—'),
    count:file.samples.length,version:judgment?.version??0,summary:(file.lab?'实读演练 · 合成转储 · ':'')+(judgment?.findings[0]?.headline??'尚未完成初查')}
}

export function addSample(file:CaseFile,info:FileInfo) {
  const id=targets.find(x=>!file.samples.some(s=>s.id===x))
  if(!id)throw new Error('每案最多调查三份样本')
  const spec=file.lab&&labSpecs(file.lab).find(s=>s.id===id)
  if(file.lab ? file.replay||!spec||info.lab!==spec.mode||info.name!==spec.name : info.lab)
    throw new Error('实读演练只允许本机按题目生成的合成转储，不能混入其他样本。')
  const sample:Sample={id,file:info,epoch:1,status:'opening',modules:[],moduleRefs:{},stacks:[],symbols:[],lookups:[],roots:[],publicSymbols:false,actions:{}}
  file.samples.push(sample)
  // 新样本无论是否位于已有 scope 都不得静默继承案件外发授权。
  delete file.grant
  return sample
}
export function requireSample(doc:CaseFile,id:Target) {
  const s=doc.samples.find(x=>x.id===id)
  if(!s) throw new Error('当前案件没有这个样本')
  return s
}
export type NewEntry=Pick<Evidence,'op'|'title'|'detail'|'source'|'coverage'>&Partial<Pick<Evidence,'purpose'|'instance'|'elapsedMs'|'replaces'>>
export class Journal {
  readonly pending=new Map<string,string>()
  constructor(readonly file:CaseFile,private readonly vault?:Vault<CaseFile,IndexRow>) {}
  add(target:Scope,input:NewEntry,raw:unknown) {
    const id='E'+String(this.file.evidence.length+1).padStart(3,'0')
    const text=typeof raw==='string'?raw:JSON.stringify(raw,null,2)
    if(text===undefined)throw new Error('没有可记录的原文')
    const row:Evidence={...input,id,at:new Date().toISOString(),target,epoch:target==='all'?0:requireSample(this.file,target).epoch,elapsedMs:input.elapsedMs??0,...receipt(text)}
    this.pending.set(id,text)
    this.file.evidence.push(row)
    return row
  }
  raw(ref:string){
    const item=this.file.evidence.find(e=>e.id===ref)
    if(!item)throw new Error('当前案件没有对应记录')
    const text=this.pending.get(ref)??this.vault?.raw(this.file.id,ref,item)
    if(text===undefined)throw new Error('原始记录不可用')
    return text
  }
  save() {
    this.file.updated=new Date().toISOString()
    if(!this.vault)return
    this.vault.save(this.file,summary(this.file),this.pending)
    this.pending.clear()
  }
  recover() {
    let changed=false
    // 早期版本会把查询失败也标记成“做过”。只清理去重索引，不重放动作或改写任何证据。
    const rejected=new Set(this.file.evidence.filter(e=>e.coverage==='failed'||e.coverage==='cancelled').map(e=>e.id))
    for (const row of this.file.sends) {
      if(row.status==='sending'){row.status='unknown';changed=true}
    }
    for (const s of this.file.samples) {
      for(const [key,ref] of Object.entries(s.actions))if(rejected.has(ref))delete s.actions[key]
      if(s.status==='opening'){s.status='cancelled';s.error='上次采集在完成前中断，可重新调查。';changed=true}
    }
    if(changed) {
      delete this.file.grant
      this.file.notices.push('检测到未完成的操作。已留存最后一次成功的记录，发送状态不明的请求不会自动重发。')
      this.save()
    }
  }
}
