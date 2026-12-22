import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { AnalysisEvent, AppSettings, KernelDumpApi, ProviderId } from '../shared/contracts'

const api: KernelDumpApi = {
  selectDump: () => ipcRenderer.invoke('dump:select'),
  getPathForFile: (file) => webUtils.getPathForFile(file),
  authorizeJoint: id => ipcRenderer.invoke('analysis:authorize-joint',id),
  diagnoseSaved: (id, provider) => ipcRenderer.invoke('analysis:diagnose-saved',id,provider),
  startAnalysis: (dumpPath, grant) => ipcRenderer.invoke('analysis:start', dumpPath, grant),
  cancelAnalysis: (sessionId) => ipcRenderer.invoke('analysis:cancel', sessionId),
  getCloudPreview: (sessionId, evidenceIds, mode) => ipcRenderer.invoke('analysis:preview', sessionId, evidenceIds, mode),
  rehearseExample: ids => ipcRenderer.invoke('analysis:rehearse', ids),
  discardPreview: previewId => ipcRenderer.invoke('analysis:discard-preview', previewId),
  confirmCloudAnalysis: (sessionId, previewId) => ipcRenderer.invoke('analysis:confirm-cloud', sessionId, previewId),
  getExample: () => ipcRenderer.invoke('analysis:example'),
  declineCloudAnalysis: (sessionId) => ipcRenderer.invoke('analysis:decline-cloud', sessionId),
  listSessions: () => ipcRenderer.invoke('sessions:list'),
  getSession: (sessionId) => ipcRenderer.invoke('sessions:get', sessionId),
  getEvidenceText: (sessionId, evidenceId) => ipcRenderer.invoke('sessions:evidence-text', sessionId, evidenceId),
  deleteSession: (sessionId) => ipcRenderer.invoke('sessions:delete', sessionId),
  exportReport: (sessionId, format, source) => ipcRenderer.invoke('report:export', sessionId, format, source),
  getProviders: () => ipcRenderer.invoke('providers:list'),
  saveProviderKey: (providerId: ProviderId, key: string) => ipcRenderer.invoke('providers:save-key', providerId, key),
  deleteProviderKey: (providerId: ProviderId) => ipcRenderer.invoke('providers:delete-key', providerId),
  testProvider: (providerId: ProviderId, candidateKey?: string) =>
    ipcRenderer.invoke('providers:test', providerId, candidateKey),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (settings: AppSettings) => ipcRenderer.invoke('settings:save', settings),
  clearSymbolCache: () => ipcRenderer.invoke('symbols:clear'),
  onAnalysisEvent: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, value: AnalysisEvent) => callback(value)
    ipcRenderer.on('analysis:event', listener)
    return () => ipcRenderer.removeListener('analysis:event', listener)
  }
}

contextBridge.exposeInMainWorld('kernelDump', api)
