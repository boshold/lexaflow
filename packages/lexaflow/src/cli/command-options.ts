import { extname } from 'node:path'
import { AI_PROVIDER_NAMES, DEFAULT_MAX_TERMS, GLOSSARY_REFERENCE_MODES, REVIEW_CHECKS } from '@bosdev/lexaflow-library'
import { z } from 'zod'

const required = (message: string) => ({ error: (issue: { input?: unknown }) => issue.input === undefined ? 'is required' : message })
export const OptionTextSchema = z.string(required('expected a value')).refine(value => value.trim().length > 0, 'must not be empty')
const list = z.string(required('expected a comma-separated list')).transform(value => value.split(',').map(item => item.trim()))
  .pipe(z.array(OptionTextSchema)).transform(values => [...new Set(values)])
const money = z.string().regex(/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i, 'expected a positive number')
  .transform(Number).pipe(z.number().finite().positive('expected a positive number'))
/** Minutes to wait for a batch: positive, at most 30 days */
const minutes = z.string().regex(/^(?:\d+(?:\.\d+)?|\.\d+)$/, 'expected a positive number of minutes').transform(Number)
  .pipe(z.number().finite().positive('expected a positive number of minutes').max(30 * 24 * 60, 'at most 43200 minutes (30 days)'))
const integer = z.string().regex(/^\d+$/, 'expected a non-negative integer').transform(Number).pipe(z.number().int().nonnegative())
const positiveInteger = z.string().regex(/^\d+$/, 'expected a positive integer').transform(Number).pipe(z.number().int().positive('expected a positive integer'))
const common = {
  config: OptionTextSchema.optional(), json: z.boolean().optional(),
  verbose: z.boolean().optional(), quiet: z.boolean().optional(),
}
type IssueContext = z.core.$RefinementCtx<unknown>
function refineLogLevel(options: { verbose?: boolean; quiet?: boolean }, context: IssueContext): void {
  if (options.verbose && options.quiet) context.addIssue({ code: 'custom', message: 'Choose either --verbose or --quiet' })
}
const selection = { locales: list.optional(), keys: OptionTextSchema.optional() }
/** Built-in adapters selectable with --provider */
const ADAPTERS = ['ai', 'deepl'] as const
const provider = { provider: z.enum(ADAPTERS).optional(), aiProvider: z.enum(AI_PROVIDER_NAMES).optional(), aiModel: OptionTextSchema.optional() }
export const TranslateSchema = z.strictObject({
  ...common, ...selection, ...provider,
  mode: z.enum(['incremental', 'missing']).optional(), humanEdits: z.enum(['preserve', 'replace']).optional(),
  dry: z.boolean().optional(), check: z.boolean().optional(), ci: z.boolean().optional(),
  force: z.boolean().optional(), includeAdopted: z.boolean().optional(), resetLock: z.boolean().optional(),
  prune: z.boolean().optional(), watch: z.boolean().optional(), nonInteractive: z.boolean().optional(), maxCost: money.optional(),
  batch: z.boolean().optional(), batchTimeout: minutes.optional(), batchCancel: z.boolean().optional(), batchDiscard: z.boolean().optional(), batchDiscardPending: z.boolean().optional(),
  batchAdopt: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/, 'expected a batch id (letters, digits, _ and -)').optional(),
}).superRefine((options, context) => {
  refineLogLevel(options, context)
  if ([options.batchCancel, options.batchDiscard, options.batchDiscardPending].filter(Boolean).length > 1) context.addIssue({ code: 'custom', message: 'Choose one of --batch-cancel, --batch-discard and --batch-discard-pending' })
  if ((options.batchCancel || options.batchDiscard || options.batchDiscardPending) && (options.dry || options.check || options.watch)) {
    context.addIssue({ code: 'custom', message: 'Batch cancel and discard cannot run with --dry, --check or --watch' })
  }
  if (options.batch && options.watch) context.addIssue({ code: 'custom', message: 'Batch mode cannot run with --watch' })
  if (options.batch === false && (options.batchTimeout !== undefined || options.batchAdopt !== undefined || options.batchCancel || options.batchDiscard || options.batchDiscardPending)) {
    context.addIssue({ code: 'custom', message: '--no-batch cannot be combined with other --batch-* options' })
  }
  if (options.mode === 'missing' && (options.force || options.prune || options.resetLock)) {
    context.addIssue({ code: 'custom', message: 'Missing mode cannot force, prune or reset the lock' })
  }
  if (options.includeAdopted && (!options.force || options.humanEdits === 'preserve')) {
    context.addIssue({ code: 'custom', message: '--include-adopted requires --force and cannot be combined with --human-edits preserve' })
  }
})
export const StatusSchema = z.strictObject({ ...common, locales: list.optional() })
export const ValidateSchema = z.strictObject({ ...common, strict: z.boolean().optional() })
export const AdoptSchema = z.strictObject({ ...common, locales: list, dry: z.boolean().optional(), resetLock: z.boolean().optional(), origin: z.enum(['baseline', 'machine']).optional() })
export const QaSchema = z.strictObject({
  ...common, ...selection, since: OptionTextSchema.optional(), baseline: OptionTextSchema.optional(), writeBaseline: OptionTextSchema.optional(),
  limit: integer.optional(), all: z.boolean().optional(), includeReviewed: z.boolean().optional(),
}).superRefine((options, context) => {
  if (options.since !== undefined && (options.baseline !== undefined || options.writeBaseline !== undefined)) {
    context.addIssue({ code: 'custom', message: '--since cannot be combined with --baseline or --write-baseline' })
  }
  if (options.limit !== undefined && options.all) context.addIssue({ code: 'custom', message: 'Choose either --limit or --all' })
})
export const ReviewSchema = z.strictObject({
  ...common, ...selection, ...provider,
  checks: list.pipe(z.array(z.enum(REVIEW_CHECKS))).optional(), baseline: OptionTextSchema.optional(),
  dry: z.boolean().optional(), maxCost: money.optional(), recheck: z.boolean().optional(),
  minSeverity: z.enum(['info', 'warning']).optional(), nonInteractive: z.boolean().optional(),
}).superRefine(refineLogLevel)
export const MergeSchema = z.strictObject({ ...common, sources: z.array(OptionTextSchema).min(1), dry: z.boolean().optional() })
export const ImportSchema = z.strictObject({
  ...common, format: z.enum(['vue-i18n', 'nuxt-i18n', 'i18next']), input: OptionTextSchema, output: OptionTextSchema, locale: OptionTextSchema.optional(),
})
const GLOSSARY_EXTENSIONS = new Set(['.json', '.json5', '.yaml', '.yml'])
export const GlossarySuggestSchema = z.strictObject({
  ...common, locales: list, out: OptionTextSchema.refine(file => GLOSSARY_EXTENSIONS.has(extname(file).toLowerCase()), 'must end in .json, .json5, .yaml or .yml'),
  fromGlossary: OptionTextSchema.optional(), referenceMode: z.enum(GLOSSARY_REFERENCE_MODES).optional(),
  maxTerms: positiveInteger.default(DEFAULT_MAX_TERMS), wrap: z.boolean().optional(), maxCost: money.optional(), dry: z.boolean().optional(),
})
export const ProviderSchema = z.strictObject({ ...common, list: z.boolean().optional() })
export const SetupGitSchema = z.strictObject({ ...common, command: OptionTextSchema.optional() })
export const RecoverSchema = z.strictObject({ ...common, dryRun: z.boolean().optional(), acknowledgeProviderCost: z.boolean().optional() })
