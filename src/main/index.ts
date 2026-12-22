import { app, BrowserWindow } from 'electron'
import { NativeRunner } from './native-runner'
import { join } from 'node:path'
import { AnalysisOrchestrator } from './orchestrator'
import { ProviderService } from './provider-service'
import { SessionStore } from './session-store'
import { registerIpc } from './ipc'

const APP_ID = 'com.local.kerneldumpagent'
let mainWindow: BrowserWindow | null = null

function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 900,
    minHeight: 620,
    backgroundColor: '#f6f9f7',
    show: false,
    autoHideMenuBar: true,
    title: 'Kernel Dump Agent Pro',
    webPreferences: {
      preload: join(__dirname, '../preload/index.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      devTools: !app.isPackaged
    }
  })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  window.webContents.session.setPermissionCheckHandler(() => false)
  window.on('closed', () => { if (mainWindow === window) mainWindow = null })
  window.webContents.on('will-navigate', (event) => event.preventDefault())
  window.once('ready-to-show', () => window.show())
  if (!app.isPackaged && process.env['ELECTRON_RENDERER_URL'] &&
      /^http:\/\/(?:127\.0\.0\.1|localhost):\d+(?:\/|$)/.test(process.env['ELECTRON_RENDERER_URL'])) {
    void window.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    void window.loadFile(join(__dirname, '../renderer/index.html'))
  }
  return window
}

async function bootstrap(): Promise<void> {
  app.setAppUserModelId(APP_ID)
  const localRoot = join(process.env['LOCALAPPDATA'] || app.getPath('userData'), 'KernelDumpAgent')
  const sessionStore = new SessionStore(join(localRoot, 'sessions'))
  const providerService = new ProviderService(app.getPath('userData'))
  const symbolCache = join(localRoot, 'symbols')
  const orchestrator = new AnalysisOrchestrator(
    sessionStore,
    providerService,
    symbolCache,
    (event) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('analysis:event', event)
    },
    new NativeRunner(join(app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'resources'), 'native', 'dump-engine.exe'))
  )
  await orchestrator.initialize()
  registerIpc({ orchestrator, providers: providerService, store: sessionStore, symbolCache, getSender: () => mainWindow?.webContents })
  app.once('before-quit', () => orchestrator.stop())
  mainWindow = createWindow()
}

if (!app.requestSingleInstanceLock()) app.quit()
else {
  app.on('second-instance', () => {
    if (mainWindow?.isMinimized()) mainWindow.restore()
    mainWindow?.focus()
  })
  app.whenReady().then(bootstrap).catch((error) => {
    console.error('应用启动失败', error instanceof Error ? error.name : 'unknown')
    app.quit()
  })
}

app.on('window-all-closed', () => app.quit())
app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) mainWindow = createWindow()
})
