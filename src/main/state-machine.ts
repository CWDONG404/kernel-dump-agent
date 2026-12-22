import type { AnalysisState } from '../shared/contracts'

const ALLOWED_TRANSITIONS: Readonly<Record<AnalysisState, readonly AnalysisState[]>> = {
  idle: ['local_scanning', 'failed', 'cancelled'],
  local_scanning: ['completed_local', 'cloud_analyzing', 'awaiting_cloud_consent', 'failed', 'cancelled'],
  awaiting_cloud_consent: ['cloud_analyzing', 'completed_local', 'cancelled'],
  cloud_analyzing: ['verifying', 'completed_ai', 'completed_local', 'cancelled'],
  verifying: ['completed_ai', 'completed_local', 'cancelled'],
  completed_ai: ['cloud_analyzing'],
  completed_local: ['cloud_analyzing'],
  failed: [],
  cancelled: []
}

export function canTransition(from: AnalysisState, to: AnalysisState): boolean {
  return from === to || ALLOWED_TRANSITIONS[from].includes(to)
}

export function assertTransition(from: AnalysisState, to: AnalysisState): void {
  if (!canTransition(from, to)) throw new Error(`非法分析状态迁移：${from} → ${to}`)
}
