import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, safeStorage, shell, type IpcMainInvokeEvent } from 'electron'
import { lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { extname, join, parse, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import type { CaseFile, IndexRow } from '../../shared/v2/case'
import { Workspace, type Host, type Picker, type Runtime } from './workspace'
import { Vault } from './vault'
import { ModelGateway } from './models'
import { bindLocalProbe, filePath, localTarget, localWorker } from './files'
import { errorText } from './collector'
import { discoverEngine, enhancementInfo, installEnhancement, viewSdkLicense } from './enhancement'

const installed=app.isPackaged
const base=join(installed?process.resourcesPath:join(app.getAppPath(),'resources'),'native')
const root=app.commandLine.getSwitchValue('user-data-dir')
function privateRoot(value:string) {
  const path=filePath(value)
  let cursor=parse(path).root
  if(path===cursor)throw new Error('请使用本机独立的应用目录')
  for(const part of path.slice(cursor.length).split(sep)) {
    cursor=join(cursor,part)
    try {mkdirSync(cursor)}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error}
    const info=lstatSync(cursor)
    if(!info.isDirectory()||info.isSymbolicLink()||realpathSync.native(cursor).toLowerCase()!==cursor.toLowerCase())throw new Error('应用目录存在非预期链接或重定向')
  }
  return path
}
const userData=privateRoot(root||join(process.env.LOCALAPPDATA||app.getPath('appData'),'KernelDumpAgentV2'))
app.setPath('userData',userData)
app.setPath('sessionData',privateRoot(join(userData,'browser')))
app.setAppUserModelId('com.cwdong404.kerneldumpagent.v2')
app.commandLine.appendSwitch('disable-background-networking')
app.commandLine.appendSwitch('disable-component-update')
const dev=!installed&&/^http:\/\/(?:127\.0\.0\.1|localhost):\d+\/?$/.test(process.env.ELECTRON_RENDERER_URL??'')?process.env.ELECTRON_RENDERER_URL:undefined
const entry=join(__dirname,'../renderer/index.html')
let win:BrowserWindow|undefined
let workspace:Workspace|undefined
let localChecks:ReturnType<typeof localWorker>|undefined
const windowRef=()=>{
  if(!win||win.isDestroyed())throw new Error('窗口已关闭')
  return win
}
const labels:Record<Picker,string>={dump:'选择内核转储',root:'添加符号目录',pdb:'选择本机 PDB 并使用所在目录',relink:'重新关联原始转储',package:'选择官方 DbgEng 包'}
const pick=async(kind:Picker)=>{
  const ext=kind==='package'?'nupkg':kind==='pdb'?'pdb':'dmp'
  const result=await dialog.showOpenDialog(windowRef(),{
    title:labels[kind],filters:kind==='root'?undefined:[{name:ext.toUpperCase(),extensions:[ext]}],
    properties:kind==='root'?['openDirectory','multiSelections','dontAddToRecent']:kind==='dump'?['openFile','multiSelections','dontAddToRecent']:['openFile','dontAddToRecent']
  })
  return result.canceled?[]:result.filePaths
}
const host:Host={
  verify:async runtime=>{
    await localTarget(join(userData,'scratch'),'directory-or-new')
    const check=await discoverEngine(base,userData)
    if(check.exe!==runtime.exe||check.dia!==runtime.dia||check.warning!==runtime.warning)throw new Error('调试环境已改变，请重启应用进行核验。')
  },
  choose:pick,
  locate:path=>shell.showItemInFolder(path),
  license:()=>viewSdkLicense(base,shell),
  async output(kind,data,signal){
    signal?.throwIfAborted()
    if(kind==='copy'){clipboard.writeText(data);return true}
    const result=await dialog.showSaveDialog(windowRef(),{title:'导出本地证据报告',defaultPath:'KDA-'+new Date().toISOString().slice(0,10)+'-report.html',
      filters:[{name:'离线 HTML 报告',extensions:['html']}],properties:['dontAddToRecent','showOverwriteConfirmation']})
    if(result.canceled||!result.filePath)return false
    signal?.throwIfAborted()
    const destination=await localTarget(result.filePath,'file-or-new')
    if(extname(destination).toLowerCase()!=='.html')throw new Error('请保存为 .html 文件')
    signal?.throwIfAborted()
    // 即使目标在文件名确认后发生变化，也绝不写入既有文件、链接或转储。
    try {await writeFile(destination,data,{flag:'wx',encoding:'utf8'})}
    catch(error){if((error as NodeJS.ErrnoException).code==='EEXIST')throw new Error('为保护先前的证据，请改用新的报告文件名');throw error}
    return true
  },
  async enhance(source,confirm,signal,progress){
    const packageFile=source==='file'?(await pick('package'))[0]:undefined
    if(source==='file'&&!packageFile)return
    const allow=await confirm({
      id:randomUUID(),kind:'enhancement',title:'开发者组件与微软许可',
      destination:source==='file'?'已选择的本地微软原包':enhancementInfo.url,
      detail:'仅供具备适用许可的开发者研发和测试自己的 Windows 程序。请阅读随附微软 SDK 条款。确认即表示你具备相应授权，同意条款并允许保留原包和本机调试副本。',
      budget:'不修改系统注册表，不发送转储、模块和调试内容。',
      payload:JSON.stringify({purpose:'DIA 类型信息与 PDB 解析',license:enhancementInfo.license,source:source==='file'?'本地离线包':enhancementInfo.url,
        bytes:enhancementInfo.bytes,sha256:enhancementInfo.sha256},null,2)
    },signal)
    if(!allow)return
    if(packageFile)await localTarget(packageFile,'file')
    await localTarget(join(userData,'debugger-enhancement'),'directory-or-new')
    signal.throwIfAborted()
    return installEnhancement(base,userData,{approved:true,signal,packageFile,progress:n=>progress(n,enhancementInfo.bytes)})
  }
}

function guard(event:IpcMainInvokeEvent) {
  if(!win||win.isDestroyed()||event.sender!==win.webContents||event.senderFrame!==win.webContents.mainFrame)throw new Error('IPC 来源不受信任')
  const source=new URL(event.senderFrame.url)
  source.hash=''
  if(dev?source.origin!==new URL(dev).origin:source.href!==pathToFileURL(entry).href)throw new Error('禁止外部来源访问案件')
  if(!workspace)throw new Error('工作区已关闭')
  return workspace
}
function register() {
  ipcMain.handle('kda:snapshot',event=>guard(event).snapshot())
  ipcMain.handle('kda:request',(event,input)=>guard(event).request(input))
  ipcMain.handle('kda:drop',(event,paths,append)=>guard(event).drop(paths,append===true))
  ipcMain.handle('kda:raw',(event,caseId,ref)=>guard(event).raw(caseId,ref))
  ipcMain.handle('kda:report',(event,caseId,options)=>guard(event).report(caseId,options))
  ipcMain.handle('kda:settings',event=>guard(event).gateway.getSettings())
  ipcMain.on('kda:window',(event,op)=>{
    if(!win||event.sender!==win.webContents||event.senderFrame!==win.webContents.mainFrame)return
    if(op==='minimize')win.minimize()
    if(op==='maximize')win.isMaximized()?win.unmaximize():win.maximize()
    if(op==='close')win.close()
  })
}
async function main(){
  Menu.setApplicationMenu(null)
  const vault=new Vault<CaseFile,IndexRow>(join(userData,'cases.sqlite'),safeStorage.isEncryptionAvailable()?{
    seal:s=>safeStorage.encryptString(s),open:buf=>safeStorage.decryptString(Buffer.from(buf))
  }:undefined)
  const gateway=new ModelGateway({directory:userData,safeStorage})
  let runtime:Runtime|undefined
  let reason:string|undefined
  try{
    // discoverEngine 同时核验基础 worker 及其依赖。只从核验过的基础目录启动路径守卫。
    runtime=await discoverEngine(base,userData)
    localChecks=localWorker(join(base,'dump-engine.exe'))
    if(!await localChecks.check(base,'directory'))throw new Error('基础安装必须位于本机固定磁盘，请修复安装后重启。')
  }catch(error){
    localChecks?.close()
    localChecks=undefined
    runtime=undefined
    reason=errorText(error)
  }
  bindLocalProbe(localChecks?.check)
  workspace=new Workspace(userData,vault,gateway,host,state=>{
    if(win&&!win.isDestroyed())win.webContents.send('kda:state',state)
  },runtime,reason)
  register()
  win=new BrowserWindow({
    width:1480,height:948,minWidth:860,minHeight:580,show:false,frame:false,backgroundColor:'#10131b',
    title:'Kernel Dump Agent V2',
    webPreferences:{
      preload:join(__dirname,'../preload/index.cjs'),contextIsolation:true,sandbox:true,nodeIntegration:false,
      devTools:!installed,webSecurity:true,webviewTag:false,allowRunningInsecureContent:false,spellcheck:false,
      navigateOnDragDrop:false
    }
  })
  const wc=win.webContents
  wc.setWindowOpenHandler(()=>({action:'deny'}))
  wc.on('will-navigate',event=>event.preventDefault())
  wc.on('will-attach-webview',event=>event.preventDefault())
  wc.session.setPermissionCheckHandler(()=>false)
  wc.session.setPermissionRequestHandler((_wc,_p,cb)=>cb(false))
  wc.session.on('will-download',event=>event.preventDefault())
  wc.session.webRequest.onBeforeRequest((details,done)=>{
    const url=new URL(details.url)
    if(dev&&[new URL(dev).origin,new URL(dev).origin.replace('http:','ws:')].includes(url.origin))return done({})
    if(url.protocol==='file:'&&url.href.startsWith(pathToFileURL(join(__dirname,'../renderer')+'/').href))return done({})
    done({cancel:!['data:','blob:','about:'].includes(url.protocol)})
  })
  win.once('ready-to-show',()=>win?.show())
  win.on('closed',()=>{win=undefined})
  if(dev)await win.loadURL(dev)
  else await win.loadFile(entry)
}

if(!app.requestSingleInstanceLock())app.quit()
else {
  app.on('second-instance',()=>{if(win?.isMinimized())win.restore();win?.focus()})
  app.on('window-all-closed',()=>app.quit())
  app.once('before-quit',()=>{workspace?.close();workspace=undefined;localChecks?.close()})
  app.whenReady().then(main).catch((error)=>{
    dialog.showErrorBox('无法打开工作台','请检查程序组件和本机案件库是否可用。'+errorText(error))
    app.quit()
  })
}
