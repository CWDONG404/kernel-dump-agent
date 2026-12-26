import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { Desktop } from '../../shared/v2/desktop'
import type { Snapshot } from '../../shared/v2/case'

const desktop:Desktop={
  snapshot:()=>ipcRenderer.invoke('kda:snapshot'),
  subscribe(listener) {
    const onChange=(_event:unknown,state:Snapshot)=>listener(state)
    ipcRenderer.on('kda:state',onChange)
    return ()=>{ipcRenderer.off('kda:state',onChange)}
  },
  send:request=>ipcRenderer.invoke('kda:request',request),
  drop(files,append) {
    if(!Array.isArray(files)||files.length<1||files.length>3)return Promise.resolve({ok:false,detail:'请选择一到三份转储'})
    return ipcRenderer.invoke('kda:drop',files.map(file=>webUtils.getPathForFile(file)),append)
  },
  raw:(caseId,ref)=>ipcRenderer.invoke('kda:raw',caseId,ref),
  report:(caseId,options)=>ipcRenderer.invoke('kda:report',caseId,options),
  settings:()=>ipcRenderer.invoke('kda:settings'),
  window:action=>ipcRenderer.send('kda:window',action)
}

contextBridge.exposeInMainWorld('kda',desktop)
