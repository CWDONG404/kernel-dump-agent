import type { AppSettings, DumpMetadata, Evidence, Hypothesis } from '../src/shared/contracts'

export const fixedSettings: AppSettings = {
  selectedProviderId: 'kimi-open-cn',
  reasoningEffort: 'high',
  maxCompletionTokens: 32768,
  symbolServerEnabled: true
}

export const fixedDump: DumpMetadata = {
  path: 'C:\\Dumps\\MEMORY.DMP',
  fileName: 'MEMORY.DMP',
  size: 4096,
  lastModified: '2026-01-02T00:00:00.000Z',
  fingerprint: 'a'.repeat(64),
  architecture: 'x64',
  dumpClass: 'kernel small dump'
}

export function evidence(overrides: Partial<Evidence> = {}): Evidence {
  return {
    id: 'ev-001',
    category: 'diagnostic',
    title: 'DbgEng 分析',
    command: '!analyze -v',
    content: 'BugCheck 9F, {3, ffff800012345678, 0, ffff800012345678}\\nProbably caused by : sample.sys',
    redactedContent: 'BugCheck 9F, {3, [ADDR_001], 0, [ADDR_001]}\\nProbably caused by : sample.sys',
    shareByDefault: true,
    createdAt: '2026-01-02T00:00:00.000Z',
    ...overrides
  }
}

export function hypothesis(overrides: Partial<Hypothesis> = {}): Hypothesis {
  return {
    id: 'hypothesis-primary',
    title: 'sample.sys',
    status: 'supported',
    confidence: 'medium',
    rationale: '自动分析与堆栈一致。',
    evidenceIds: ['ev-001'],
    updatedAt: '2026-01-02T00:00:00.000Z',
    ...overrides
  }
}
