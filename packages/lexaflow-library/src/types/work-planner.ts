import { z } from 'zod'
import type { RuntimeValue } from '../emitters/grouped.js'
import type { GroupLock, TargetState } from '../lock/v8-schema.js'
import type { TransactionPrune } from '../lock/transaction.js'
import type { OutputSnapshot } from '../core/output-snapshot.js'
import { GroupHumanEditsSchema, GroupTranslationModeSchema, type GroupDiagnostic } from './group-engine.js'
import type { RuntimeGroup } from './runtime-group.js'
import type { SourcePath } from './source-tree.js'

/** Why a group is pending, in precedence order: the first that applies */
export const PendingReasonSchema = z.enum(['blocked', 'missing', 'invalid', 'stale', 'untracked', 'drift', 'count', 'meaning'])
export type PendingReason = z.infer<typeof PendingReasonSchema>

export const GroupPlanOptionsSchema = z.strictObject({
  mode: GroupTranslationModeSchema.default('incremental'),
  humanEdits: GroupHumanEditsSchema.optional(),
  force: z.boolean().default(false),
  includeAdopted: z.boolean().default(false),
  prune: z.boolean().default(false),
  resetLock: z.boolean().default(false),
  check: z.boolean().default(false),
  dry: z.boolean().default(false),
  locales: z.array(z.string().min(1)).optional(),
  keys: z.string().min(1).optional(),
  handWrittenLocales: z.array(z.string().min(1)).default([]),
}).superRefine((options, context) => {
  if (options.mode === 'missing' && (options.force || options.prune || options.resetLock)) {
    context.addIssue({ code: 'custom', message: 'Missing mode rejects force, prune and reset-lock' })
  }
  if (options.includeAdopted && (!options.force || options.humanEdits === 'preserve')) {
    context.addIssue({ code: 'custom', message: 'Include-adopted requires force and contradicts explicit preserve' })
  }
}).transform(options => ({ ...options, humanEdits: options.includeAdopted ? 'replace' as const : options.humanEdits ?? 'preserve' }))
export type GroupPlanOptions = z.input<typeof GroupPlanOptionsSchema>

export interface SourceArtifactWork {
  file: string
  originalBytes: Uint8Array | null
  desiredBytes: Uint8Array
}
export interface OrphanGroup {
  id: string
  locale: string
  file: string
  path: SourcePath
}
export interface MessageWorkSnapshot {
  lock: GroupLock
  lockFile: string
  outputs: readonly OutputSnapshot[]
  sourceFiles: readonly string[]
  /** Captured with canonicalWriteResource before planning, including absent destinations. */
  canonicalResources: ReadonlyMap<string, string>
  sourceArtifacts?: readonly SourceArtifactWork[]
  /** Captured against all configured groups, before action filters. */
  orphans?: readonly OrphanGroup[]
  preserveMeaningConflicts?: boolean
}
export type GroupWorkAction =
  | { kind: 'translate' | 'raw'; group: RuntimeGroup; inputHash: string; skipReview: boolean }
  | { kind: 'accept' | 'record-drift'; group: RuntimeGroup; state: TargetState }
  | { kind: 'retain' | 'unselected' | 'blocked'; group: RuntimeGroup }
export interface ArrayWorkDependency {
  file: string
  path: SourcePath
  required: Array<{ id: string; locale: string }>
}
export interface PlannedPrune {
  file: string
  prune: TransactionPrune
  groups: OrphanGroup[]
  /** Generation actions that must succeed before committing this container prune. */
  required: Array<{ id: string; locale: string }>
}
export interface GroupPlanMetrics {
  selected: number
  present: number
  missing: number
  outdated: number
  /** Adopted or accepted values of a hand-written locale whose source changed; reported, never regenerated, not pending */
  outdatedProtected: number
  drifted: number
  untracked: number
  invalid: number
  protected: number
  countPending: number
  pending: number
  toTranslate: number
  raw: number
  skipped: number
}
export interface MessageWorkPlan {
  options: z.output<typeof GroupPlanOptionsSchema>
  actions: GroupWorkAction[]
  pending: Array<{ id: string; locale: string; reason: PendingReason }>
  metrics: GroupPlanMetrics
  locales: Record<string, GroupPlanMetrics>
  diagnostics: GroupDiagnostic[]
  sourceArtifacts: SourceArtifactWork[]
  prunes: PlannedPrune[]
  arrays: ArrayWorkDependency[]
}
export interface ObservedArrayWork {
  file: string
  path: SourcePath
  existing: RuntimeValue | undefined
  descendants: RuntimeGroup[]
}
