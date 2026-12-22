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

export const ReviewModeSchema = z.enum(['single', 'loop'])
export type ReviewMode = z.infer<typeof ReviewModeSchema>
export const MAX_REVIEW_ROUNDS = 3
export const ReviewRoundSchema = z.object({
  round: z.number().int().min(1).max(MAX_REVIEW_ROUNDS),
  tool: z.enum(['initial', 'read_evidence', 'trace_reference']),
  addedIds: z.array(z.string().regex(/^ev-[a-z0-9-]+$/i)),
  // 只记录固定类别和已脱敏地址代号，不保存模型自由文本或思维链。
  reference: z.string().regex(/^\[ADDR_\d{3,8}\]$/).optional()
})
export type ReviewRound = z.infer<typeof ReviewRoundSchema>
export const ReviewTraceSchema = z.object({
  mode: ReviewModeSchema,
  allowedIds: z.array(z.string().regex(/^ev-[a-z0-9-]+$/i)),
  rounds: z.array(ReviewRoundSchema).min(1).max(MAX_REVIEW_ROUNDS),
  stop: z.enum(['finished', 'budget', 'exhausted', 'no_match'])
})
export type ReviewTrace = z.infer<typeof ReviewTraceSchema>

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
  'review.round',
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
  round: ReviewRoundSchema.optional(),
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

export const DiagnosticBriefSchema = z.object({
  cause: z.string(),
  subject: z.string(),
  confidence: z.enum(['low', 'medium', 'high']),
  basis: z.enum(['mapped', 'trap', 'power', 'pool', 'automatic', 'system', 'none', 'conflict']),
  offset: z.string().optional(),
  phase: z.enum(['driver_entry', 'audio_free', 'pool_free']).optional(),
  followUp: z.string().optional(),
  reasons: z.array(z.object({ text: z.string(), evidenceIds: z.array(z.string()) })),
  limit: z.string(),
  next: z.string()
})
export type DiagnosticBrief = z.infer<typeof DiagnosticBriefSchema>

export const JointDiagnosisSchema = z.object({
  focus: z.string().optional(),
  insight: z.string(),
  next: z.string(),
  rounds: z.array(z.object({
    question: z.string(), result: z.string(), evidenceIds: z.array(z.string()), features: z.array(z.string()).optional()
  })).min(1).max(3)
})
export type JointDiagnosis = z.infer<typeof JointDiagnosisSchema>

export const ReportV1Schema = z.object({
  brief: DiagnosticBriefSchema.optional(),
  joint: JointDiagnosisSchema.optional(),
  aiOutcome: z.enum(['offline','unavailable','unsupported','failed','cancelled','interrupted','pending','legacy']).optional(),
  refreshed: z.boolean().optional(),
  schemaVersion: z.literal(1),
  sessionId: z.string(),
  generatedAt: z.string(),
  analyzerVersion: z.string(),
  synthetic: z.boolean().optional(),
  fromHtml: z.boolean().optional(),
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
  apiUsage: ApiUsageSchema.optional(),
  review: ReviewTraceSchema.optional()
})
export type ReportV1 = z.infer<typeof ReportV1Schema>

export const KimiAnalysisSchema = z.object({
  summary: z.string().trim().min(1),
  rootCause: z.object({
    title: z.string().trim().min(1),
    confidence: z.enum(['low', 'medium', 'high']),
    explanation: z.string().trim().min(1),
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
  credentialSource: z.enum(['local', 'environment']).optional(),
  environmentAvailable: z.boolean().optional(),
  maskedKey: z.string().optional(),
  selected: z.boolean()
})
export type ProviderPublicState = z.infer<typeof ProviderPublicStateSchema>

export const AppSettingsSchema = z.object({
  selectedProviderId: ProviderIdSchema.default('kimi-open-cn'),
  reasoningEffort: ReasoningEffortSchema.default('high'),
  maxCompletionTokens: z.number().int().min(4096).max(131072).default(32768),
  symbolServerEnabled: z.boolean().default(false),
  useEnvironmentKey: z.boolean().optional()
})
export type AppSettings = z.infer<typeof AppSettingsSchema>

// 只保留本地判断，不为对照视图再复制一份原始调试输出。
export const AssessmentSchema = ReportV1Schema.pick({
  brief: true, aiOutcome: true, generatedAt: true, analyzerVersion: true, summary: true, rootCause: true, hypotheses: true,
  contributingFactors: true, remediation: true, uncertainties: true
})
export type Assessment = z.infer<typeof AssessmentSchema>
export type Rehearsal = { trace: ReviewTrace; analysis: KimiAnalysis }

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
  localAssessment: AssessmentSchema.optional(),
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
  mode: ReviewModeSchema,
  initialIds: z.array(z.string()),
  maxRounds: z.number().int().min(1).max(MAX_REVIEW_ROUNDS),
  expiresAt: z.number(),
  sessionId: z.string(),
  providerId: ProviderIdSchema,
  model: z.string(),
  reasoningEffort: ReasoningEffortSchema,
  evidence: z.array(EvidenceSchema.pick({ id: true, title: true, category: true, command: true, redactedContent: true })),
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
  authorizeJoint(providerId: ProviderId | null): Promise<string | undefined>
  diagnoseSaved(sessionId: string, providerId: ProviderId): Promise<void>
  startAnalysis(dumpPath: string, grant?: string): Promise<SessionSummary>
  cancelAnalysis(sessionId: string): Promise<void>
  getCloudPreview(sessionId: string, evidenceIds?: string[], mode?: ReviewMode): Promise<CloudPreview>
  rehearseExample(evidenceIds: string[]): Promise<Rehearsal>
  discardPreview(previewId: string): Promise<void>
  confirmCloudAnalysis(sessionId: string, previewId: string): Promise<void>
  getExample(): Promise<SessionSummary>
  declineCloudAnalysis(sessionId: string): Promise<void>
  listSessions(): Promise<SessionIndex[]>
  getSession(sessionId: string): Promise<SessionSummary | null>
  getEvidenceText(sessionId: string, evidenceId: string): Promise<string>
  deleteSession(sessionId: string): Promise<void>
  exportReport(sessionId: string, format: 'html' | 'json', source?: 'local' | 'kimi'): Promise<string | null>
  getProviders(): Promise<ProviderPublicState[]>
  saveProviderKey(providerId: ProviderId, key: string): Promise<ProviderPublicState[]>
  deleteProviderKey(providerId: ProviderId): Promise<ProviderPublicState[]>
  testProvider(providerId: ProviderId, candidateKey?: string): Promise<{ ok: boolean; model?: string; message: string }>
  getSettings(): Promise<AppSettings>
  saveSettings(settings: AppSettings): Promise<AppSettings>
  clearSymbolCache(): Promise<void>
  onAnalysisEvent(callback: (event: AnalysisEvent) => void): () => void
}
