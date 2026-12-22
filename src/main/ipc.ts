import { dialog, ipcMain, type WebContents } from 'electron'
import { rm } from 'node:fs/promises'
import type { AnalysisOrchestrator } from './orchestrator'
import type { ProviderService } from './provider-service'
import type { SessionStore } from './session-store'
import { exportReport } from './exporter'
import { rehearseExample } from './rehearsal'
import { createExample } from './example'
import { EXAMPLE_ID } from '../shared/constants'
import { localReport, sessionView, withBrief } from './session-view'
import { SESSION_ID } from './session-store'
import { AppSettingsSchema, ProviderIdSchema, ReviewModeSchema } from '../shared/contracts'

export function registerIpc(options: {
  orchestrator: AnalysisOrchestrator
  providers: ProviderService
  store: SessionStore
  symbolCache: string
  getSender: () => WebContents | undefined
}): void {
  const { orchestrator, providers, store, symbolCache } = options
  const handle: typeof ipcMain.handle = (channel, listener) => {
    ipcMain.handle(channel, (event, ...args: unknown[]) => {
      if (event.sender !== options.getSender() || !event.senderFrame || event.senderFrame !== event.sender.mainFrame) {
        throw new Error('拒绝非应用主窗口的请求')
      }
      return listener(event, ...args)
    })
  }
  handle('analysis:example', () => sessionView(createExample()))
  handle('analysis:rehearse', (_event, ids: unknown) => rehearseExample(parseEvidenceIds(ids) ?? []))

  handle('dump:select', async () => {
    const result = await dialog.showOpenDialog({
      title: '选择 Windows 内核转储或本工具导出的 HTML 报告',
      properties: ['openFile'],
      filters: [{ name: '内核转储或已导出的报告', extensions: ['dmp','html'] }, { name: 'Windows Dump', extensions: ['dmp'] }]
    })
    return result.canceled ? null : result.filePaths[0] ?? null
  })
  handle('analysis:authorize-joint', (_event, id: unknown) =>
    orchestrator.authorizeJoint(id === null ? null : ProviderIdSchema.parse(id)))
  handle('analysis:start', async (_event, path: unknown, grant?: unknown) => {
    if (typeof path !== 'string' || !path) throw new Error('无效的 Dump 路径')
    return sessionView(await orchestrator.start(path, grant === undefined ? undefined : parseId(grant)))
  })
  handle('analysis:diagnose-saved', (_event, id: unknown, provider:unknown) =>
    orchestrator.diagnoseSaved(parseId(id),ProviderIdSchema.parse(provider)))
  handle('analysis:cancel', (_event, sessionId: unknown) => orchestrator.cancel(parseId(sessionId)))
  handle('analysis:preview', (_event, sessionId: unknown, evidenceIds?: unknown, mode: unknown = 'single') =>
    orchestrator.getCloudPreview(parseId(sessionId), parseEvidenceIds(evidenceIds), ReviewModeSchema.parse(mode))
  )
  handle('analysis:discard-preview', (_event, previewId: unknown) => orchestrator.discardPreview(parseId(previewId)))
  handle('analysis:confirm-cloud', (_event, sessionId: unknown, previewId: unknown) =>
    orchestrator.confirmCloud(parseId(sessionId), parseId(previewId))
  )
  handle('analysis:decline-cloud', (_event, sessionId: unknown) => orchestrator.declineCloud(parseId(sessionId)))
  handle('sessions:list', () => store.list())
  handle('sessions:get', async (_event, sessionId: unknown) => {
    const session = await store.get(parseId(sessionId))
    return session ? sessionView(session) : null
  })
  handle('sessions:evidence-text', async (_event, sessionId: unknown, evidenceId: unknown) => {
    const session = sessionId === EXAMPLE_ID ? createExample() : await store.get(parseId(sessionId))
    const item = session?.evidence.find(item => item.id === evidenceId)
    if (!item) throw new Error('找不到这条证据')
    return item.content
  })
  handle('sessions:delete', (_event, sessionId: unknown) => orchestrator.remove(parseId(sessionId)))
  handle('report:export', async (_event, sessionId: unknown, format: unknown, source?: unknown) => {
    if (format !== 'html' && format !== 'json') throw new Error('无效的导出格式')
    const session = sessionId === EXAMPLE_ID ? createExample() : await store.get(parseId(sessionId))
    if (!session?.report) throw new Error('当前会话没有可导出的报告')
    const report = source === 'local' ? localReport(session) : session.report
    if (!report || (source && source !== report.source)) throw new Error('当前报告已变化，请重新选择')
    return exportReport(withBrief(report,session.events), format)
  })
  handle('providers:list', () => providers.listPublicState())
  handle('providers:save-key', (_event, providerId: unknown, key: unknown) => {
    if (typeof key !== 'string') throw new Error('API Key 必须是字符串')
    return providers.saveKey(ProviderIdSchema.parse(providerId), key)
  })
  handle('providers:delete-key', (_event, providerId: unknown) =>
    providers.deleteKey(ProviderIdSchema.parse(providerId))
  )
  handle('providers:test', (_event, providerId: unknown, candidateKey?: unknown) => {
    if (candidateKey !== undefined && typeof candidateKey !== 'string') throw new Error('候选 Key 格式错误')
    return providers.testConnection(ProviderIdSchema.parse(providerId), candidateKey)
  })
  handle('settings:get', () => providers.getSettings())
  handle('settings:save', (_event, settings: unknown) => providers.saveSettings(AppSettingsSchema.parse(settings)))
  handle('symbols:clear', async () => {
    if (orchestrator.busy) throw new Error('请先结束当前分析任务')
    await rm(symbolCache, { recursive: true, force: true })
  })
}

function parseId(value: unknown): string {
  if (typeof value !== 'string' || !SESSION_ID.test(value)) throw new Error('无效的会话标识')
  return value
}

function parseEvidenceIds(value: unknown): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string' && /^ev-[a-z0-9-]+$/i.test(item))) {
    throw new Error('无效的证据列表')
  }
  return value
}
