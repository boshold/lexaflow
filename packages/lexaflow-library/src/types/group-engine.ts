import { z } from 'zod'
import { LexaflowConfigSchema } from '../config/schema.js'
import { AiConfigSchema } from '../adapters/ai/schema.js'
import { ReviewTermNotesSchema } from '../lock/review-policy.js'
import { MessageDiagnosticSchema, MessagePolicySchema } from './message-gate.js'
import type { SuggestGlossaryOptions, SuggestGlossaryResult } from '../core/glossary.js'
import type { AdoptOptions, AdoptResult, MergeLocksOptions, ReviewOptions, ReviewRunResult, StatusOptions, StatusResult, TranslateOptions, TranslateResult } from './engine.js'
import type { LeftoverWordCount, QaOptions, QaResult } from './qa.js'
import type { ValidationResult } from './validation.js'

export const GroupTranslationModeSchema = z.enum(['incremental', 'missing'])
export const GroupHumanEditsSchema = z.enum(['preserve', 'replace'])
export type GroupTranslationMode = z.infer<typeof GroupTranslationModeSchema>
export type GroupHumanEdits = z.infer<typeof GroupHumanEditsSchema>

export const GroupConfigSchema = z.object({
  ...LexaflowConfigSchema.shape,
  handWrittenLocales: z.array(z.string()).default([]),
  ai: AiConfigSchema.extend({ termNotes: ReviewTermNotesSchema }).optional(),
  translation: LexaflowConfigSchema.shape.translation.unwrap().extend({
    mode: GroupTranslationModeSchema.default('incremental'),
    humanEdits: GroupHumanEditsSchema.default('preserve'),
  }).prefault({}),
  validation: LexaflowConfigSchema.shape.validation.unwrap().extend({
    linkFallbackLocales: z.record(z.string(), z.array(z.string()).transform(locales => [...new Set(locales)])).default({}),
    htmlMessages: z.enum(['reject', 'allow']).optional(),
  }).prefault({}),
}).superRefine((config, context) => {
  const result = LexaflowConfigSchema.safeParse(config)
  if (!result.success) for (const issue of result.error.issues) context.addIssue({ code: 'custom', path: issue.path, message: issue.message })
}).transform(config => ({
  ...config,
  validation: {
    ...config.validation,
    htmlMessages: config.validation.htmlMessages ?? (config.outputFormat === 'nuxt-i18n' ? 'reject' : 'allow'),
  },
}))
export type GroupConfig = z.output<typeof GroupConfigSchema>
export type GroupConfigInput = z.input<typeof GroupConfigSchema>

export const GroupDiagnosticSchema = MessageDiagnosticSchema.extend({ file: z.string().optional() })
export type GroupDiagnostic = z.infer<typeof GroupDiagnosticSchema>
export const GroupGatePolicySchema = MessagePolicySchema.extend({ qa: LexaflowConfigSchema.shape.qa })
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

export interface GroupExecutionControl {
  signal?: AbortSignal
  deadlineAt?: number
}
export interface GroupEngineOptions { cwd?: string }
export interface GroupTranslateOptions extends TranslateOptions, GroupExecutionControl {
  mode?: GroupTranslationMode
  humanEdits?: GroupHumanEdits
}
export interface GroupTranslateResult extends TranslateResult {
  toTranslate: number
  protected: number
  untracked: number
  invalid: number
  sourceFilesWritten: number
  diagnostics: GroupDiagnostic[]
  cancelled?: true
  deadlineExceeded?: true
}
export interface GroupStatusResult extends Omit<StatusResult, 'locales'> {
  locales: Array<StatusResult['locales'][number] & { invalid: number; protected: number; untracked: number; countPending: number }>
  diagnostics: GroupDiagnostic[]
}
export interface GroupQaResult extends QaResult { diagnostics: GroupDiagnostic[] }
export interface GroupQaReport extends GroupQaResult { leftoverWords: LeftoverWordCount[] }
export interface GroupReviewOptions extends ReviewOptions, GroupExecutionControl {}
export interface GroupReviewResult extends ReviewRunResult {
  diagnostics?: GroupDiagnostic[]
  cancelled?: true
  deadlineExceeded?: true
}
export interface GroupAdoptResult extends AdoptResult { invalid: number; diagnostics: GroupDiagnostic[] }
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

export interface GroupEngineServices {
  translate(options?: GroupTranslateOptions): Promise<GroupTranslateResult>
  validate(): Promise<ValidationResult>
  status(options?: StatusOptions): Promise<GroupStatusResult>
  qa(options?: QaOptions): Promise<GroupQaResult>
  review(options?: GroupReviewOptions): Promise<GroupReviewResult>
  adopt(options: AdoptOptions): Promise<GroupAdoptResult>
  suggestGlossary(options: SuggestGlossaryOptions): Promise<SuggestGlossaryResult>
  mergeLocks(options: MergeLocksOptions): Promise<GroupMergeLocksResult>
  watch(options?: GroupTranslateOptions): Promise<void>
  stopWatch(): void
}
export interface GroupEngine extends GroupEngineServices {}
