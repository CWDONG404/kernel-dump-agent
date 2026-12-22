import { z } from 'zod'

export const AnalysisStateSchema = z.enum([
  'idle',
  'local_scanning',
  'awaiting_cloud_consent',
  'cloud_analyzing',
  'verifying',
  'completed_ai',
  'completed_local',
  'failed',
  'cancelled'
])

export type AnalysisState = z.infer<typeof AnalysisStateSchema>

export const ProviderIdSchema = z.enum(['kimi-open-cn', 'kimi-open-global', 'kimi-code'])
export type ProviderId = z.infer<typeof ProviderIdSchema>

export const ReasoningEffortSchema = z.enum(['low', 'high', 'max'])
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>

export const EvidenceCategorySchema = z.enum([
  'dump',
  'bugcheck',
  'symbols',
  'stack',
  'modules',
  'thread',
  'locks',
  'blackbox',
  'system',
  'diagnostic'
])
export type EvidenceCategory = z.infer<typeof EvidenceCategorySchema>

export const EvidenceSchema = z.object({
  id: z.string().min(1),
  category: EvidenceCategorySchema,
  title: z.string().min(1),
  command: z.string().optional(),
  content: z.string(),
  redactedContent: z.string(),
  shareByDefault: z.boolean(),
  createdAt: z.string()
})
export type Evidence = z.infer<typeof EvidenceSchema>

export const HypothesisSchema = z.object({
  id: z.string(),
  title: z.string(),
  status: z.enum(['candidate', 'supported', 'rejected']),
  confidence: z.enum(['low', 'medium', 'high']),
  rationale: z.string(),
  evidenceIds: z.array(z.string()),
  updatedAt: z.string()
})
export type Hypothesis = z.infer<typeof HypothesisSchema>

export const AnalysisEventTypeSchema = z.enum([
  'phase.started',
  'phase.completed',
  'command.output',
  'evidence.added',
  'hypothesis.updated',
  'reasoning.delta',
  'warning',
  'fatal',
  'state.changed',
  'report.ready'
])
export type AnalysisEventType = z.infer<typeof AnalysisEventTypeSchema>

export const AnalysisEventSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  type: AnalysisEventTypeSchema,
  phase: z.string(),
  message: z.string(),
  detail: z.string().optional(),
  evidenceId: z.string().optional(),
  hypothesisId: z.string().optional(),
  timestamp: z.string()
})
export type AnalysisEvent = z.infer<typeof AnalysisEventSchema>

export const DumpMetadataSchema = z.object({
  path: z.string(),
  fileName: z.string(),
  size: z.number().nonnegative(),
  lastModified: z.string(),
  fingerprint: z.string(),
  architecture: z.string().default('x64'),
  dumpClass: z.string().default('unknown')
})
export type DumpMetadata = z.infer<typeof DumpMetadataSchema>

export const ApiUsageSchema = z.object({
  providerId: ProviderIdSchema,
  model: z.string(),
  requestId: z.string().optional(),
  promptTokens: z.number().nonnegative().optional(),
  completionTokens: z.number().nonnegative().optional(),
  totalTokens: z.number().nonnegative().optional()
})
export type ApiUsage = z.infer<typeof ApiUsageSchema>

export const ReportV1Schema = z.object({
  schemaVersion: z.literal(1),
  sessionId: z.string(),
  generatedAt: z.string(),
  analyzerVersion: z.string(),
  synthetic: z.boolean().optional(),
  source: z.enum(['local', 'kimi']),
  dump: DumpMetadataSchema,
  bugcheck: z.object({
    code: z.string(),
    name: z.string(),
    parameters: z.array(z.string())
  }),
  symbolHealth: z.object({
    status: z.enum(['healthy', 'partial', 'unavailable']),
    summary: z.string()
  }),
  summary: z.string(),
  rootCause: z.object({
    title: z.string(),
    confidence: z.enum(['low', 'medium', 'high']),
    explanation: z.string(),
    evidenceIds: z.array(z.string())
  }),
  hypotheses: z.array(HypothesisSchema),
  contributingFactors: z.array(z.string()),
  remediation: z.array(z.string()),
  uncertainties: z.array(z.string()),
  evidence: z.array(EvidenceSchema),
  apiUsage: ApiUsageSchema.optional()
})
export type ReportV1 = z.infer<typeof ReportV1Schema>

export const KimiAnalysisSchema = z.object({
  summary: z.string().min(1),
  rootCause: z.object({
    title: z.string().min(1),
    confidence: z.enum(['low', 'medium', 'high']),
    explanation: z.string().min(1),
    evidenceIds: z.array(z.string()).min(1)
  }),
  hypotheses: z.array(HypothesisSchema.extend({
    title: z.string().trim().min(1),
    rationale: z.string().trim().min(1),
    evidenceIds: z.array(z.string()).min(1)
  })),
  contributingFactors: z.array(z.string()),
  remediation: z.array(z.string()),
  uncertainties: z.array(z.string())
})
export type KimiAnalysis = z.infer<typeof KimiAnalysisSchema>

export const ProviderPublicStateSchema = z.object({
  id: ProviderIdSchema,
  name: z.string(),
  baseUrl: z.string(),
  defaultModel: z.string(),
  configured: z.boolean(),
  maskedKey: z.string().optional(),
  selected: z.boolean()
})
export type ProviderPublicState = z.infer<typeof ProviderPublicStateSchema>

export const AppSettingsSchema = z.object({
  selectedProviderId: ProviderIdSchema.default('kimi-open-cn'),
  reasoningEffort: ReasoningEffortSchema.default('high'),
  maxCompletionTokens: z.number().int().min(4096).max(131072).default(32768),
  symbolServerEnabled: z.boolean().default(false)
})
export type AppSettings = z.infer<typeof AppSettingsSchema>

export const SessionSummarySchema = z.object({
  id: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  state: AnalysisStateSchema,
  dump: DumpMetadataSchema,
  events: z.array(AnalysisEventSchema),
  evidence: z.array(EvidenceSchema),
  hypotheses: z.array(HypothesisSchema),
  report: ReportV1Schema.optional(),
  error: z.string().optional()
})
export type SessionSummary = z.infer<typeof SessionSummarySchema>

export type SessionIndex = Pick<SessionSummary, 'id' | 'updatedAt' | 'state'> & {
  fileName: string
  stopCode?: string
}

export const CloudPreviewSchema = z.object({
  previewId: z.string().uuid(),
  canSend: z.boolean(),
  selectedIds: z.array(z.string()),
  expiresAt: z.number(),
  sessionId: z.string(),
  providerId: ProviderIdSchema,
  model: z.string(),
  reasoningEffort: ReasoningEffortSchema,
  evidence: z.array(EvidenceSchema.pick({ id: true, title: true, category: true, redactedContent: true })),
  request: z.record(z.string(), z.unknown())
})
export type CloudPreview = z.infer<typeof CloudPreviewSchema>

export const NativeEventSchema = z.object({
  type: z.enum([
    'phase.started',
    'phase.completed',
    'command.output',
    'warning',
    'fatal',
    'metadata'
  ]),
  phase: z.string().optional(),
  message: z.string().optional(),
  command: z.string().optional(),
  category: EvidenceCategorySchema.optional(),
  output: z.string().optional(),
  dumpClass: z.string().optional(),
  architecture: z.string().optional()
})
export type NativeEvent = z.infer<typeof NativeEventSchema>

export interface KernelDumpApi {
  selectDump(): Promise<string | null>
  getPathForFile(file: File): string
  startAnalysis(dumpPath: string): Promise<SessionSummary>
  cancelAnalysis(sessionId: string): Promise<void>
  getCloudPreview(sessionId: string, evidenceIds?: string[]): Promise<CloudPreview>
  discardPreview(previewId: string): Promise<void>
  confirmCloudAnalysis(sessionId: string, previewId: string): Promise<void>
  getExample(): Promise<SessionSummary>
  declineCloudAnalysis(sessionId: string): Promise<void>
  listSessions(): Promise<SessionIndex[]>
  getSession(sessionId: string): Promise<SessionSummary | null>
  getEvidenceText(sessionId: string, evidenceId: string): Promise<string>
  deleteSession(sessionId: string): Promise<void>
  exportReport(sessionId: string, format: 'html' | 'json'): Promise<string | null>
  getProviders(): Promise<ProviderPublicState[]>
  saveProviderKey(providerId: ProviderId, key: string): Promise<ProviderPublicState[]>
  deleteProviderKey(providerId: ProviderId): Promise<ProviderPublicState[]>
  testProvider(providerId: ProviderId, candidateKey?: string): Promise<{ ok: boolean; model?: string; message: string }>
  getSettings(): Promise<AppSettings>
  saveSettings(settings: AppSettings): Promise<AppSettings>
  clearSymbolCache(): Promise<void>
  onAnalysisEvent(callback: (event: AnalysisEvent) => void): () => void
}
