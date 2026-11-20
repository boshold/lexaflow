import { z } from 'zod'
import { LexaflowConfigSchema, GroupTranslationModeSchema, GroupHumanEditsSchema } from '../config/schema.js'
import { MessageDiagnosticSchema, MessagePolicySchema } from './message-gate.js'
import type { SuggestGlossaryOptions, SuggestGlossaryResult } from '../core/glossary.js'
import type { AdoptOptions, AdoptResult, MergeLocksOptions, ReviewOptions, ReviewRunResult, StatusOptions, StatusResult, TranslateOptions, TranslateResult } from './engine.js'
import type { LeftoverWordCount, QaOptions, QaResult } from './qa.js'
import type { ValidationResult } from './validation.js'
import type { ExecutionControlOptions } from '../core/execution-control.js'

export { GroupTranslationModeSchema, GroupHumanEditsSchema } from '../config/schema.js'
export type GroupTranslationMode = z.infer<typeof GroupTranslationModeSchema>
export type GroupHumanEdits = z.infer<typeof GroupHumanEditsSchema>
export const GroupConfigSchema = LexaflowConfigSchema
export type GroupConfig = z.output<typeof GroupConfigSchema>
export type GroupConfigInput = z.input<typeof GroupConfigSchema>

export const GroupDiagnosticSchema = MessageDiagnosticSchema.extend({ file: z.string().optional() })
export type GroupDiagnostic = z.infer<typeof GroupDiagnosticSchema>
export const GroupGatePolicySchema = MessagePolicySchema
export type GroupGatePolicy = z.input<typeof GroupGatePolicySchema>

export const GroupCommandErrorSchema = z.object({
  name: z.literal('GroupCommandError'),
  code: z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/),
  message: z.string().min(1).max(2000),
  exitCode: z.number().int().min(1).max(255),
  file: z.string().optional(),
  key: z.string().optional(),
  locale: z.string().optional(),
})
export type GroupCommandError = z.infer<typeof GroupCommandErrorSchema>

export interface GroupExecutionControl extends ExecutionControlOptions {}
export interface GroupEngineOptions { cwd?: string }
export type GroupTranslateOptions = TranslateOptions
export type GroupTranslateResult = TranslateResult
export type GroupStatusResult = StatusResult
export type GroupQaResult = QaResult
export interface GroupQaReport extends GroupQaResult { leftoverWords: LeftoverWordCount[] }
export type GroupReviewOptions = ReviewOptions
export type GroupReviewResult = ReviewRunResult
export type GroupAdoptResult = AdoptResult
export const GroupMergeLocksResultSchema = z.strictObject({
  added: z.number().int().nonnegative(),
  unchanged: z.number().int().nonnegative(),
  conflicts: z.array(z.string()),
  written: z.boolean(),
  diagnostics: z.array(GroupDiagnosticSchema).optional(),
})
export type GroupMergeLocksResult = z.infer<typeof GroupMergeLocksResultSchema>

const CatalogPathSchema = z.string().min(1).refine(value => value.trim().length > 0)
export const GroupImportOptionsSchema = z.strictObject({
  format: z.enum(['vue-i18n', 'nuxt-i18n', 'i18next']),
  input: CatalogPathSchema,
  output: CatalogPathSchema,
  locale: z.string().trim().min(1).optional(),
  cwd: CatalogPathSchema.optional(),
})
export type GroupImportOptions = z.infer<typeof GroupImportOptionsSchema>
export interface GroupImportResult { imported: number; written: boolean; diagnostics: GroupDiagnostic[] }
export type GroupImportCatalog = (options: GroupImportOptions) => Promise<GroupImportResult>

export interface GroupWatchOptions extends GroupTranslateOptions {
  /** Stop the session on SIGINT/SIGTERM (default false); for CLI processes, not for embedding hosts */
  handleSignals?: boolean
}

export interface WatchSession {
  closed: Promise<void>
  stop(): Promise<void>
}

export interface GroupEngineServices {
  translate(options?: GroupTranslateOptions): Promise<GroupTranslateResult>
  validate(): Promise<ValidationResult>
  status(options?: StatusOptions): Promise<GroupStatusResult>
  qa(options?: QaOptions): Promise<GroupQaResult>
  review(options?: GroupReviewOptions): Promise<GroupReviewResult>
  adopt(options: AdoptOptions): Promise<GroupAdoptResult>
  suggestGlossary(options: SuggestGlossaryOptions): Promise<SuggestGlossaryResult>
  mergeLocks(options: MergeLocksOptions): Promise<GroupMergeLocksResult>
  watch(options?: GroupWatchOptions): Promise<WatchSession>
  stopWatch(): Promise<void>
}
export interface GroupEngine extends GroupEngineServices {}
