import { setTimeout as delay } from 'node:timers/promises'
import type { NativeData, NativeModule, NativeResult, NativeStack } from '../../shared/v2/native'
import { targets, type Replay, type Sample, type Target, type Waiting } from '../../shared/v2/case'
import { addSample, newCase } from './journal'
import type { Query } from './bridge'

/** 练习材料只保存原子观察。策略、判断和 UI 均不读取场景答案。 */
export function createExercise(branch:Replay) {
  const file=newCase('待机恢复超时 · 批次 04',branch)
  for(const id of targets) addSample(file,{name:'样本 '+id+' · 合成快照',path:'',stamp:'',modified:0,bytes:0,sha256:''})
  return file
}

const moduleData = [
  ['ntoskrnl.exe','10.0.26100.1','matched'],['AsterFlt.sys','2.4.8.0','matched'],['OrbitBus.sys','5.1.2.0','not_found'],
  ['ACPI.sys','10.0.26100.1','deferred'],['Wdf01000.sys','1.35.0.0','exports'],['pci.sys','10.0.26100.1','deferred'],
  ['HorizonHid.sys','1.6.0.7','mismatch'],['storport.sys','10.0.26100.1','not_attempted']
] as const
function hex(id:Target,offset:number) {
  return '0x'+(0xffffc40000000000n+BigInt(targets.indexOf(id))*0x10000000n+BigInt(offset)).toString(16)
}
function modules(id:Target):NativeModule[]{
  return moduleData.map(([name,version,symbolState],i)=>{
    const matched=symbolState==='matched'
    const guid=String(i+1).repeat(32)
    const pdb=name.split('.')[0]+'.pdb'
    const begin=0x100000*(i+1)
    return {id:'m'+i,index:i,name,version,base:hex(id,begin),end:hex(id,begin+0x80000),size:0x80000,timestamp:1700123123+i,
      checksum:100+i,loaded:true,symbolState,symbolType:matched?'pdb':symbolState,attempted:symbolState!=='deferred'&&symbolState!=='not_attempted',
      pdbName:pdb,pdbGuid:guid,pdbAge:1,pdbKey:guid+'1',expectedFrom:'dump',pdbPath:matched?'合成符号集 / '+pdb:undefined,
      actualPdbAge:matched?1:undefined,actualPdbGuid:matched?guid:undefined,source:matched?'合成符号集':undefined,
      reason:matched?'合成标识一致':symbolState==='mismatch'?'候选 PDB 与快照身份不符':'合成材料未包含完整符号',hasTypes:matched,hasPublics:matched}
  })
}

function replayStack(id:Target,threadId:string):NativeStack {
  const trace: [number,string][] =threadId==='current'
    ?[[0,'nt!KeBugCheckEx'],[0,'nt!PopIrpWatchdogBugcheck'],[0,'nt!PopIrpWatchdog'],[0,'nt!KiProcessExpiredTimerList']]
    :threadId==='t1'?[[0,'nt!KeWaitForSingleObject'],[1,'AsterFlt!PowerWorker'],[0,'nt!PspSystemThreadStartup']]
    :[[0,'nt!KeWaitForMultipleObjects'],[2,''],[0,'nt!PspSystemThreadStartup']]
  const list=modules(id)
  return {
    contextRestored:true,threadId,truncated:false,frames:trace.map(([index,symbol],i)=>({
      index:i,ip:hex(id,0x100000*(index+1)+0x200+i*72),stack:hex(id,0x1008000+i*112),
      returnAddress:hex(id,0x100080+i*80),mapping:'unique',module:list[index]!.name,moduleId:'m'+index,
      rva:'0x'+(0x200+i*72).toString(16),symbol:symbol||undefined
    }))
  }
}
export const exerciseOpen=(id:Target):NativeData['open']=>({
  architecture:'x64',code:0x9f,args:['0x3',hex(id,0x12000),hex(id,0x25170),hex(id,0x39480)],
  build:26100,processors:12,dumpClass:id==='A'?'Small · 合成':'Kernel · 合成',symbolPath:'合成符号集',loaded:moduleData.length,unloaded:0
})
export async function exerciseRead(s:Sample,command:Query,signal:AbortSignal,latency=0):Promise<NativeResult> {
  if(latency)await delay(latency,undefined,{signal})
  signal.throwIfAborted()
  const id=s.id, list=modules(id), op=command.op
  const base={id:'practice',op,output:'教学回放 · 合成观察，未调用本机调试引擎',elapsedMs:0}
  let data:NativeData[keyof NativeData]|undefined
  if(op==='modules'){
    const items=command.moduleId?list.filter(m=>m.id===command.moduleId):list
    data={modules:items,offset:0,loaded:list.length,unloaded:0,missing:[],total:list.length,nextOffset:null}
  }else if(op==='power'){
    const irp=hex(id,0x39480),pdo=hex(id,0x12000)
    const layers=[1,2,5].map((index,i)=>({index:i+1,current:i===0,major:22,minor:2,device:i===2?pdo:hex(id,0x13000+i*0x100),
      moduleId:'m'+index,module:list[index]!.name,driver:hex(id,0x42000+i*0x100),driverStart:list[index]!.base}))
    data={subtype:3,irp,pdo,triage:hex(id,0x25170),triageVerified:true,currentLocation:1,stackCount:3,layers,devices:layers}
  }else if(op==='threads'){
    const threads=[0,1,2].slice(0,id==='A'?1:3).map(i=>({id:'t'+i,address:hex(id,0x71080+i*0x1000),state:i===0?2:5,
      current:i===0,process:hex(id,0x66000),tid:'0x'+(0x40+i*4).toString(16),pid:'0x4'}))
    data={scope:id==='A'?'current_only':'process_list',threads,offset:0,total:threads.length,nextOffset:null}
  }else if(op==='stack'&&['current','t0','t1','t2'].includes(command.threadId??'current')){
    const thread=command.threadId??'current'
    data=replayStack(id,thread==='t0'?'current':thread)
  }
  if(!data)return {...base,ok:false,complete:false,data:{},reason:'回放未收录此动作'}
  return {...base,ok:true,complete:!(op==='threads'&&id==='A'),data}
}
export function exerciseWait(id:Target,branch:Replay):Waiting {
  const base:Waiting={origin:'replay',state:'unknown',phase:'D0 → D3',basis:''}
  if(id==='A')return {...base,basis:'小型快照没有保留与本机请求关联的队列对象页。'}
  if(id==='C'&&branch==='partial')return {...base,basis:'队列记录在交接区间前中断，后续对象页没有保存。'}
  const request=hex(id,0x39480)
  if(id==='C'&&branch==='counterexample')return {...base,state:'forwarded',owner:'AsterFlt.sys',thread:'t2',
    basis:'请求 '+request+' 与下层设备交接事件一致。区间完整，线程 t2 在等待下层完成。'}
  return {...base,state:'queued',owner:'AsterFlt.sys',thread:'t1',
    basis:'队列项绑定请求 '+request+'，发送条件仍未满足。线程 t1 等待的完成事件与该项相符。'}
}
