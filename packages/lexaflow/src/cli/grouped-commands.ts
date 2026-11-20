import { resolve } from 'node:path'
import { z } from 'zod'
import { AI_PROVIDER_NAMES, ExecutionCleanupError, FLAGGED_REVIEW_SHARE, REVIEW_CHECKS, RunStoppedError, createExecutionControl, leftoverWordCounts, newQaFindings } from '@bosdev/lexaflow-library'
import type { AiProvider, GroupCommandError, GroupEngine, GroupExecutionControl, GroupImportCatalog, GroupQaResult, GroupReviewResult, GroupTranslateOptions, GroupTranslateResult, QaFinding, TranslateResult } from '@bosdev/lexaflow-library'
import type { LexaflowConfig } from '@bosdev/lexaflow-library'
import { renderAcceptedEchoes, renderBatchEstimate, renderBatchRun, renderBatchSizeChanges, renderCollapsedForms, renderDroppedForms, renderRepairedEncoding, renderReviewFlagged, renderBudgetLine, renderEstimate, renderStop, renderUsage, reportContext } from './report.js'
import { renderQaSummary, renderLeftoverWords } from './qa-report.js'
import type { JsonReporter } from './json-reporter.js'

const text = z.string().min(1).refine(value => value.trim().length > 0)
const list = z.string().transform(value => value.split(',').map(item => item.trim()))
  .pipe(z.array(text).min(1)).transform(values => [...new Set(values)])
const money = z.string().regex(/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i)
  .transform(Number).pipe(z.number().finite().positive())
/** Minutes to wait for a batch: positive, at most 30 days */
const minutes = z.string().regex(/^(?:\d+(?:\.\d+)?|\.\d+)$/).transform(Number).pipe(z.number().finite().positive().max(30 * 24 * 60))
const integer = z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().nonnegative())
const common = {
  config: text.optional(), json: z.boolean().optional(),
  verbose: z.boolean().optional(), quiet: z.boolean().optional(),
}
const selection = { locales: list.optional(), keys: text.optional() }
const provider = { provider: text.optional(), aiProvider: z.enum(AI_PROVIDER_NAMES).optional(), aiModel: text.optional() }
const TranslateSchema = z.strictObject({
  ...common, ...selection, ...provider,
  mode: z.enum(['incremental', 'missing']).optional(), humanEdits: z.enum(['preserve', 'replace']).optional(),
  dry: z.boolean().optional(), check: z.boolean().optional(), ci: z.boolean().optional(),
  force: z.boolean().optional(), includeAdopted: z.boolean().optional(), resetLock: z.boolean().optional(),
  prune: z.boolean().optional(), watch: z.boolean().optional(), nonInteractive: z.boolean().optional(), maxCost: money.optional(),
  batch: z.boolean().optional(), batchTimeout: minutes.optional(), batchCancel: z.boolean().optional(), batchDiscard: z.boolean().optional(), batchDiscardPending: z.boolean().optional(),
  batchAdopt: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/).optional(),
}).superRefine((options, context) => {
  if ([options.batchCancel, options.batchDiscard, options.batchDiscardPending].filter(Boolean).length > 1) context.addIssue({ code: 'custom', message: 'Choose one of --batch-cancel, --batch-discard and --batch-discard-pending' })
  if ((options.batchCancel || options.batchDiscard || options.batchDiscardPending) && (options.dry || options.check || options.watch)) {
    context.addIssue({ code: 'custom', message: 'Batch cancel and discard cannot run with --dry, --check or --watch' })
  }
  if (options.batch && options.watch) context.addIssue({ code: 'custom', message: 'Batch mode cannot run with --watch' })
  if (options.mode === 'missing' && (options.force || options.prune || options.resetLock)) {
    context.addIssue({ code: 'custom', message: 'Missing mode cannot force, prune or reset the lock' })
  }
  if (options.includeAdopted && (!options.force || options.humanEdits === 'preserve')) {
    context.addIssue({ code: 'custom', message: 'Include-adopted requires force and cannot preserve human edits' })
  }
  if (options.json && options.watch) context.addIssue({ code: 'custom', message: 'JSON watch is unsupported' })
})
const StatusSchema = z.strictObject({ ...common, locales: list.optional() })
const ValidateSchema = z.strictObject(common)
const AdoptSchema = z.strictObject({ ...common, locales: list, dry: z.boolean().optional(), resetLock: z.boolean().optional(), origin: z.enum(['baseline', 'machine']).optional() })
const QaSchema = z.strictObject({
  ...common, ...selection, since: text.optional(), baseline: text.optional(), writeBaseline: text.optional(),
  limit: integer.optional(), all: z.boolean().optional(), includeReviewed: z.boolean().optional(),
}).superRefine((options, context) => {
  if (options.since !== undefined && (options.baseline !== undefined || options.writeBaseline !== undefined)) {
    context.addIssue({ code: 'custom', message: 'Since cannot use a baseline' })
  }
})
const ReviewSchema = z.strictObject({
  ...common, ...selection, ...provider,
  checks: list.pipe(z.array(z.enum(REVIEW_CHECKS))).optional(), baseline: text.optional(),
  dry: z.boolean().optional(), maxCost: money.optional(), recheck: z.boolean().optional(),
  minSeverity: z.enum(['info', 'warning']).optional(), nonInteractive: z.boolean().optional(),
})
const MergeSchema = z.strictObject({ ...common, sources: z.array(text).min(1), dry: z.boolean().optional() })
const ImportSchema = z.strictObject({
  ...common, format: z.enum(['vue-i18n', 'nuxt-i18n', 'i18next']), input: text, output: text, locale: text.optional(),
})

export interface GroupEngineFactoryRequest {
  config?: string
  cwd: string
  provider?: string
  aiProvider?: AiProvider
  aiModel?: string
  requireAiProvider: boolean
  nonInteractive: boolean
}
export interface GroupCommandContext { engine: GroupEngine; sourceLocale: string; config?: LexaflowConfig }
export interface GroupedCommandDependencies {
  engineFactory(request: GroupEngineFactoryRequest): Promise<GroupCommandContext>
  importCatalog: GroupImportCatalog
  reporter: JsonReporter
  baseline?: {
    read(file: string): Promise<ReadonlySet<string>>
    write(file: string, findings: readonly QaFinding[]): Promise<void>
  }
  globalConfig?: string
  env?: NodeJS.ProcessEnv
  cwd?: string
  executionControl?: GroupExecutionControl
}

function commandError(code: string, message: string, exitCode = 2): GroupCommandError {
  return { name: 'GroupCommandError', code, message, exitCode }
}

const DomainErrorSchema = z.object({
  name: z.string(), code: z.string().optional(), file: z.string().optional(), path: z.string().optional(),
  key: z.string().optional(), locale: z.string().optional(),
  paths: z.array(text).min(1).optional(), resources: z.array(text).min(1).optional(),
}).superRefine((error, context) => {
  if ((error.name === 'InspectionSnapshotError' || error.name === 'RecoveryConflictError') && error.paths === undefined) {
    context.addIssue({ code: 'custom', path: ['paths'], message: 'Affected paths are required' })
  }
  if (error.name === 'WriteResourceError' && error.resources === undefined) {
    context.addIssue({ code: 'custom', path: ['resources'], message: 'Affected resources are required' })
  }
})
const domainNames = new Set(['BatchStateError', 'GroupLockError', 'InspectionSnapshotError', 'TransactionError', 'RecoveryConflictError', 'WriteResourceError', 'OutputSnapshotError', 'SourceCatalogError'])
const domainCodes: Record<string, { code: string; message: string; exitCode: number }> = {
  CANCELLED: { code: 'CANCELLED', message: 'Command cancelled.', exitCode: 130 },
  DEADLINE_EXCEEDED: { code: 'DEADLINE_EXCEEDED', message: 'Command deadline exceeded.', exitCode: 3 },
  LOCK_UNSUPPORTED_VERSION: { code: 'LOCK_VERSION_UNSUPPORTED', message: 'Lock version is unsupported; snapshot output and explicitly rebuild/adopt the lock.', exitCode: 2 },
  LOCK_INVALID_JSON: { code: 'LOCK_INVALID', message: 'Lock data is invalid.', exitCode: 2 },
  LOCK_INVALID_SCHEMA: { code: 'LOCK_INVALID', message: 'Lock data is invalid.', exitCode: 2 },
  RECOVERY_REQUIRED: { code: 'RECOVERY_REQUIRED', message: 'An interrupted transaction requires recovery before inspection.', exitCode: 3 },
  RECOVERY_CONFLICT: { code: 'RECOVERY_CONFLICT', message: 'Transaction recovery conflicts with current files; preserve the recovery evidence.', exitCode: 3 },
  CONCURRENT_MODIFICATION: { code: 'CONCURRENT_MODIFICATION', message: 'Files changed during inspection; retry the command.', exitCode: 3 },
  LOCK_CONTENDED: { code: 'LOCK_CONTENDED', message: 'Another writer holds a required resource.', exitCode: 3 },
  SOURCE_CHANGED: { code: 'SOURCE_CHANGED', message: 'Source changed before commit; retry the command.', exitCode: 3 },
  OUTPUT_CHANGED: { code: 'OUTPUT_CHANGED', message: 'Output changed before commit; edits were preserved.', exitCode: 3 },
  LOCK_CHANGED: { code: 'CONCURRENT_MODIFICATION', message: 'Lock changed before commit; retry the command.', exitCode: 3 },
  TRANSACTION_BUSY: { code: 'LOCK_CONTENDED', message: 'An overlapping transaction is active.', exitCode: 3 },
  TRANSACTION_INVALID: { code: 'WRITE_FAILED', message: 'Transaction could not be committed safely.', exitCode: 3 },
  OUTPUT_INVALID: { code: 'OUTPUT_INVALID', message: 'Existing output cannot be read or validated safely.', exitCode: 2 },
  SOURCE_INVALID: { code: 'SOURCE_INVALID', message: 'Translation source is invalid.', exitCode: 2 },
  SOURCE_COLLISION: { code: 'SOURCE_INVALID', message: 'Translation source has conflicting identities.', exitCode: 2 },
  BATCH_OPEN: { code: 'BATCH_OPEN', message: 'A submitted Message Batch is recorded; rerun with --batch to resume it, or --batch-discard to drop it.', exitCode: 2 },
  BATCH_STATE_INVALID: { code: 'BATCH_STATE_INVALID', message: 'The batch state file cannot be read; check it, or remove it after cancelling the batch.', exitCode: 2 },
  BATCH_STATE_MISMATCH: { code: 'BATCH_STATE_MISMATCH', message: 'The recorded batch was submitted with another model or endpoint; rerun with that setup or use --batch-discard.', exitCode: 2 },
  BATCH_ADOPT_AMBIGUOUS: { code: 'BATCH_ADOPT_AMBIGUOUS', message: 'The submitted batch could not be identified; rerun with --batch-adopt <id>, or drop it with --batch-discard-pending.', exitCode: 2 },
  BATCH_RESULTS_EXPIRED: { code: 'BATCH_RESULTS_EXPIRED', message: 'The recorded batch results expired (kept 29 days); the earlier batch was billed. Rerun with --batch-discard, then --batch to submit again.', exitCode: 2 },
  BATCH_UNSUPPORTED: { code: 'BATCH_UNSUPPORTED', message: 'Message Batches need ai.provider anthropic and a run without --dry for cancel or discard.', exitCode: 2 },
}

export function normalizeGroupedCommandError(error: unknown): unknown {
  const parsed = DomainErrorSchema.safeParse(error)
  if (!parsed.success) return error
  const { name, code } = parsed.data
  if (name === 'ConfigError') return { ...commandError('CONFIG_INVALID', 'Configuration is invalid.'), ...(parsed.data.file === undefined ? {} : { file: parsed.data.file }) }
  if (name === 'UsageError') return commandError('INVALID_OPTIONS', 'Command options are invalid.')
  if (name === 'LockFileError') return commandError('LOCK_INVALID', 'Lock data is invalid.')
  if (name === 'ExecutionCleanupError') return commandError('CLEANUP_TIMEOUT', 'Execution cleanup timed out.', 3)
  if (name === 'ExecutionStoppedError' && (code === 'CANCELLED' || code === 'DEADLINE_EXCEEDED')) {
    return { name: 'GroupCommandError', ...domainCodes[code] }
  }
  if (domainNames.has(name) && code !== undefined && Object.hasOwn(domainCodes, code)) {
    const { file, path, paths, resources, key, locale } = parsed.data
    return { name: 'GroupCommandError', ...domainCodes[code], file: file ?? path ?? paths?.[0] ?? resources?.[0], key, locale }
  }
  return error
}

function translateExit(result: TranslateResult & { cancelled?: true; deadlineExceeded?: true }, options: GroupTranslateOptions): number {
  if (result.cancelled) return 130
  if (result.deadlineExceeded) return 3
  if (result.stopped) return 4
  if ('diagnostics' in result && Array.isArray(result.diagnostics) && result.diagnostics.some(diagnostic => typeof diagnostic === 'object' && diagnostic !== null && 'severity' in diagnostic && diagnostic.severity === 'error')) return 3
  if (result.failed > 0 || options.check && result.pending > 0 || !options.dry && result.pending > 0) return 3
  if (options.ci && result.translated > 0) return 3
  if (options.ci && result.errors.length > 0) return 1
  return 0
}
function reviewExit(result: GroupReviewResult): number {
  if (result.cancelled) return 130
  if (result.deadlineExceeded) return 3
  if (result.stopped) return 4
  return result.locales.some(locale => locale.failed > 0) || result.diagnostics?.some(diagnostic => diagnostic.severity === 'error') ? 3 : 0
}

const ResultDiagnosticsSchema = z.object({ diagnostics: z.array(z.object({ code: z.string(), message: z.string(), file: z.string().optional() })).optional() })

interface CommandOutcome { result: unknown; code: number; terminal: string }
export function createGroupedCommandHandlers(dependencies: GroupedCommandDependencies) {
  const { reporter } = dependencies
  const cwd = resolve(dependencies.cwd ?? process.cwd())
  const env = dependencies.env ?? process.env
  async function run(work: () => Promise<CommandOutcome | { code: number }>): Promise<number> {
    let outcome: CommandOutcome | { code: number }
    try { outcome = await work() }
    catch (error) {
      if (!(error instanceof ExecutionCleanupError) || error.result === undefined) return reporter.error(normalizeGroupedCommandError(error))
      const result = error.result
      outcome = { result, code: 3, terminal: 'translated' in result ? translationSummary(result) : reviewSummary(result, undefined, undefined, false) }
    }
    if ('result' in outcome) {
      const diagnostics = ResultDiagnosticsSchema.safeParse(outcome.result)
      if (diagnostics.success) for (const diagnostic of diagnostics.data.diagnostics ?? []) {
        await reporter.log(`${diagnostic.code}: ${diagnostic.message}${diagnostic.file ? ` (${diagnostic.file})` : ''}`)
      }
      await reporter.result(outcome.result, outcome.terminal)
    }
    return outcome.code
  }
  function parse<T>(schema: z.ZodType<T>, input: unknown): T {
    const result = schema.safeParse(input)
    if (!result.success) throw commandError('INVALID_OPTIONS', 'Command options are invalid.')
    return result.data
  }
  function context(options: { config?: string; provider?: string; aiProvider?: AiProvider; aiModel?: string; nonInteractive?: boolean; ci?: boolean }, requireAiProvider: boolean) {
    const config = options.config ?? dependencies.globalConfig ?? (env.LEXAFLOW_CONFIG?.trim() ? env.LEXAFLOW_CONFIG : undefined)
    if (config !== undefined) parse(text, config)
    return dependencies.engineFactory({
      config, cwd, provider: options.provider, aiProvider: options.aiProvider, aiModel: options.aiModel,
      requireAiProvider, nonInteractive: options.nonInteractive === true || options.ci === true || reporter.json,
    })
  }
  async function controlledContext(options: Parameters<typeof context>[0], requireAiProvider: boolean, baselineFile?: string) {
    const control = createExecutionControl(dependencies.executionControl)
    try {
      control.throwIfStopped()
      const baseline = baselineFile === undefined ? undefined : await control.wait(readBaseline(baselineFile))
      const loaded = await control.wait(context(options, requireAiProvider))
      return { ...loaded, baseline }
    } finally { control.dispose() }
  }
  function baselineIO() {
    if (!dependencies.baseline) throw commandError('BASELINE_INVALID', 'Baseline file access is unavailable.')
    return dependencies.baseline
  }
  async function readBaseline(file: string): Promise<ReadonlySet<string>> {
    try { return await baselineIO().read(resolve(cwd, file)) }
    catch { throw commandError('BASELINE_INVALID', 'Baseline file could not be read or validated.') }
  }
  async function writeBaseline(file: string, findings: readonly QaFinding[]): Promise<void> {
    try { await baselineIO().write(resolve(cwd, file), findings) }
    catch { throw commandError('WRITE_FAILED', 'QA baseline could not be written.', 3) }
  }

  return {
    translate: (input: unknown) => run(async () => {
      const options = parse(TranslateSchema, input)
      if (options.watch && reporter.json) throw commandError('INVALID_OPTIONS', 'JSON watch is unsupported.')
      const { engine, config } = await controlledContext(options, !options.check && !options.dry)
      const request: GroupTranslateOptions = {
        ...dependencies.executionControl,
        mode: options.mode, humanEdits: options.includeAdopted ? 'replace' : options.humanEdits,
        dry: options.dry, check: options.check, ci: options.ci, force: options.force, prune: options.prune,
        locales: options.locales, keys: options.keys, maxCost: options.maxCost,
        includeAdopted: options.includeAdopted, resetLock: options.resetLock,
        ...(options.batch === undefined ? {} : { batch: options.batch }),
        ...(options.batchTimeout === undefined ? {} : { batchTimeoutMinutes: options.batchTimeout }),
        ...(options.batchCancel ? { batchAction: 'cancel' as const } : options.batchDiscard ? { batchAction: 'discard' as const } : options.batchDiscardPending ? { batchAction: 'discard-pending' as const } : {}),
        ...(options.batchAdopt === undefined ? {} : { batchAdopt: options.batchAdopt }),
      }
      if (options.watch) {
        const control = createExecutionControl(request)
        try {
          const session = await engine.watch(request)
          try { await session.closed }
          finally { await session.stop() }
          control.throwIfStopped()
          return { code: 0 }
        } finally { control.dispose() }
      }
      let result: TranslateResult | GroupTranslateResult
      try { result = await engine.translate(options.ci ? { ...request, ci: false } : request) }
      catch (error) { if (!(error instanceof RunStoppedError)) throw error; result = error.result }
      return { result, code: translateExit(result, request), terminal: translationSummary(result, config, options.maxCost ?? config?.translation.maxCost) }
    }),
    validate: (input: unknown) => run(async () => {
      const { engine } = await context(parse(ValidateSchema, input), false)
      const result = await engine.validate()
      for (const [severity, issues] of [['error', result.errors], ['warning', result.warnings]] as const) {
        for (const issue of issues) await reporter.log(`[${severity}] [${issue.rule}] ${issue.locale ? `[${issue.locale}] ` : ''}${issue.file ? `${issue.file}:` : ''}${issue.key || '<root>'}${issue.form === undefined ? '' : ` (form ${issue.form})`}: ${issue.message}`)
      }
      return { result, code: result.isValid ? 0 : 2, terminal: `${result.errors.length} errors, ${result.warnings.length} warnings` }
    }),
    status: (input: unknown) => run(async () => {
      const options = parse(StatusSchema, input)
      const { engine } = await context(options, false)
      const result = await engine.status({ locales: options.locales })
      return { result, code: 0, terminal: result.locales.map(locale => `${locale.locale}: ${locale.translated} present, ${locale.missing} missing, ${locale.outdated} outdated, ${locale.drifted} drifted, ${locale.coverage}% coverage${locale.handWritten ? ' (hand-written)' : ''}`).join('\n') || 'No target locales' }
    }),
    adopt: (input: unknown) => run(async () => {
      const options = parse(AdoptSchema, input)
      const { engine } = await context(options, false)
      const result = await engine.adopt({ locales: options.locales, dry: options.dry, resetLock: options.resetLock, ...(options.origin ? { origin: options.origin } : {}) })
      const origins = (counts: { machine: number; baseline: number; human: number } | undefined) => counts
        ? ` [${(['machine', 'baseline', 'human'] as const).filter(origin => counts[origin] > 0).map(origin => `${counts[origin]} ${origin}`).join(', ') || 'no origin changes'}]` : ''
      const lines = result.locales.map(locale => `${locale.locale}: ${locale.adopted} adopted${options.origin ? origins(locale.origins) : ''}${locale.handEdited > 0 ? ` (${locale.handEdited} hand edit(s), kept by translate --force)` : ''}, ${locale.unchanged} unchanged, ${locale.missing} missing`)
      if (result.invalid > 0) lines.push(`${result.invalid} invalid`)
      if (options.dry) lines.push('Dry run: lock not written')
      return { result, code: result.invalid > 0 || result.diagnostics.some(diagnostic => diagnostic.severity === 'error') ? 3 : 0, terminal: lines.join('\n') || 'No adoption work' }
    }),
    qa: (input: unknown) => run(async () => {
      const options = parse(QaSchema, input)
      const baseline = options.baseline === undefined ? undefined : await readBaseline(options.baseline)
      const { engine, sourceLocale } = await context(options, false)
      const result: GroupQaResult = await engine.qa({ locales: options.locales, keys: options.keys, since: options.since })
      if (options.writeBaseline !== undefined) await writeBaseline(options.writeBaseline, result.findings)
      const findings = baseline ? newQaFindings(result.findings, baseline) : result.newFindings ?? result.findings
      const open = findings.filter(finding => !finding.reviewed)
      const filtered = baseline !== undefined || result.newFindings !== undefined
      const shown = options.includeReviewed ? findings : open
      const structuralFailure = result.diagnostics.some(diagnostic => diagnostic.severity === 'error')
      const failed = structuralFailure || options.writeBaseline === undefined && (filtered ? open.some(finding => finding.severity !== 'info') : result.errors > 0)
      const report = { ...result, ...(filtered ? { newFindings: findings } : {}), leftoverWords: leftoverWordCounts(shown, sourceLocale) }
      const lines = [...renderQaSummary(shown, Object.keys(result.checked)), ...renderLeftoverWords(report.leftoverWords)]
      for (const check of [...new Set(shown.map(finding => finding.check))]) {
        const findings = shown.filter(finding => finding.check === check)
        const listed = options.all ? findings : findings.slice(0, options.limit ?? 20)
        lines.push(`${check} (${findings[0]!.severity}, ${findings.length})`)
        for (const finding of listed) lines.push(`[${finding.locale}] ${finding.namespace ? `${finding.namespace}::` : ''}${finding.key}: ${finding.message}`, `  source: ${finding.source}`, `  target: ${finding.target}`)
        if (listed.length < findings.length) lines.push(`... ${findings.length - listed.length} more (--all lists them)`)
      }
      lines.push(`${result.errors} errors, ${result.warnings} warnings, ${result.infos} info`)
      return { result: report, code: failed ? 1 : 0, terminal: lines.join('\n') }

    }),
    review: (input: unknown) => run(async () => {
      const options = parse(ReviewSchema, input)
      const { engine, config, baseline } = await controlledContext(options, !options.dry, options.baseline)
      const result = await engine.review({ ...dependencies.executionControl, locales: options.locales, keys: options.keys, checks: options.checks, baseline, dry: options.dry, maxCost: options.maxCost, recheck: options.recheck, minSeverity: options.minSeverity })
      return { result, code: reviewExit(result), terminal: reviewSummary(result, config, options.maxCost ?? config?.translation.maxCost, options.dry === true) }
    }),
    merge: (input: unknown) => run(async () => {
      const options = parse(MergeSchema, input)
      const sources = options.sources.map(source => {
        const separator = source.lastIndexOf('=')
        if (separator < 1) throw commandError('INVALID_OPTIONS', 'Lock sources must use file=namespace.')
        return { file: parse(text, source.slice(0, separator)), namespace: source.slice(separator + 1) }
      })
      const { engine } = await context(options, false)
      const result = await engine.mergeLocks({ sources, dry: options.dry })
      return { result, code: result.diagnostics?.some(diagnostic => diagnostic.severity === 'error') ? 3 : 0, terminal: `${result.added} added, ${result.unchanged} unchanged, ${result.conflicts.length} conflicts` }
    }),
    import: (input: unknown) => run(async () => {
      const options = parse(ImportSchema, input)
      const result = await dependencies.importCatalog({ format: options.format, input: options.input, output: options.output, locale: options.locale, cwd })
      return { result, code: result.diagnostics.some(diagnostic => diagnostic.severity === 'error') ? 3 : 0, terminal: `${result.imported} imported${result.written ? '' : ', unchanged'}` }
    }),
  }
}

function translationSummary(result: TranslateResult, config?: LexaflowConfig, maxCost?: number): string {
  const lines = [`${result.translated} translated, ${result.pending} pending, ${result.failed} failed`]
  if (result.cancelled) lines.push('Run cancelled.')
  if (result.deadlineExceeded) lines.push('Run deadline exceeded.')
  if (result.handWritten !== undefined) lines.push(`Hand-written: ${result.handWritten.join(', ')} (only missing and source-changed values are translated)`)
  if (result.countPending) lines.push(`${result.countPending} count message(s) need plural forms`)
  for (const error of result.errors) lines.push(`[${error.locale}] ${error.key}: ${error.error}`)
  const report = result.usage ?? result.estimate
  if (report) {
    const context = reportContext(config, report.total.model, report.total.billing)
    if (result.usage) lines.push(renderUsage(result.usage, context))
    for (const line of [renderReviewFlagged(result), renderAcceptedEchoes(result), renderCollapsedForms(result), renderDroppedForms(result), renderRepairedEncoding(result), renderBatchSizeChanges(result)]) if (line !== undefined) lines.push(line)
    if (result.estimate) {
      lines.push(renderEstimate(result.estimate, context))
      const split = renderBatchEstimate(result.estimate.total)
      if (split !== undefined) lines.push(split)
      if (config?.ai?.review === 'flagged') lines.push(`Review: flagged items only; the estimate assumes ${Number(((config.ai.reviewFlaggedShare ?? FLAGGED_REVIEW_SHARE) * 100).toFixed(1))}% of the items are flagged`)
      if (maxCost !== undefined) {
        const line = renderBudgetLine(maxCost, result.estimate.total)
        if (line !== undefined) lines.push(line)
      }
    }
  }
  const batch = renderBatchRun(result)
  if (batch !== undefined) lines.push(batch)
  if (result.stopped) lines.push(renderStop(result))
  return lines.join('\n')
}

function reviewSummary(result: GroupReviewResult, config: LexaflowConfig | undefined, maxCost: number | undefined, dry: boolean): string {
  const lines = result.locales.map(locale => {
    const { skipped } = locale
    if (skipped.handWritten !== undefined) return `${locale.locale}: hand-written locale, not reviewed (${skipped.handWritten} with findings)`
    const counts = dry ? [`${locale.toReview} to review`] : [
      `${locale.reviewed} reviewed`, `${locale.corrected} corrected`, `${locale.unchanged} unchanged`,
      ...(locale.dropped > 0 ? [`${locale.dropped} correction(s) dropped`] : []),
      ...(locale.failed > 0 ? [`${locale.failed} failed`] : []),
      ...(locale.notSent > 0 ? [`${locale.notSent} not sent (stopped)`] : []),
    ]
    const skips = [
      ...(skipped.adopted > 0 ? [`${skipped.adopted} adopted`] : []),
      ...(skipped.pending > 0 ? [`${skipped.pending} pending`] : []),
      ...(skipped.drifted > 0 ? [`${skipped.drifted} drifted`] : []),
      ...(skipped.structural > 0 ? [`${skipped.structural} structural`] : []),
      ...(skipped.reviewed > 0 ? [`${skipped.reviewed} accepted earlier (--recheck sends them)`] : []),
    ]
    return `${locale.locale}: ${locale.selected} with findings, ${counts.join(', ')}${skips.length ? `; skipped ${skips.join(', ')}` : ''}`
  })
  const report = result.usage ?? result.estimate
  if (report) {
    const context = reportContext(config, report.total.model, report.total.billing)
    if (result.usage) lines.push(renderUsage(result.usage, context))
    if (result.estimate) {
      lines.push(renderEstimate(result.estimate, context))
      if (maxCost !== undefined) {
        const line = renderBudgetLine(maxCost, result.estimate.total)
        if (line !== undefined) lines.push(line)
      }
    }
  }
  if (dry) lines.push('Dry run: nothing sent, nothing written')
  if (result.cancelled) lines.push('Run cancelled.')
  if (result.deadlineExceeded) lines.push('Run deadline exceeded.')
  if (result.stopped) {
    const hint = dry ? 'Raise --max-cost to run it.' : result.locales.some(locale => locale.reviewed > 0)
      ? 'Corrections so far are written; raise --max-cost or rerun later.' : 'Raise --max-cost or rerun later.'
    lines.push(`Stopped: ${result.stopped.message}. ${hint}`)
  }
  return lines.join('\n') || 'No review work'
}
