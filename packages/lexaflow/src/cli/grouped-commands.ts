import { existsSync, readFileSync } from 'node:fs'
import { extname, resolve } from 'node:path'
import { z } from 'zod'
import { AI_PROVIDER_NAMES, DEFAULT_MAX_TERMS, ExecutionCleanupError, FLAGGED_REVIEW_SHARE, GLOSSARY_REFERENCE_MODES, REVIEW_CHECKS, RunStoppedError, createExecutionControl, getAdapterErrorUsage, leftoverWordCounts, newQaFindings, parseSourceFile, serializeSourceFile } from '@bosdev/lexaflow-library'
import type { AiProvider, AiProviderStatus, Glossary, GroupEngine, GroupExecutionControl, GroupImportCatalog, GroupQaResult, GroupReviewResult, GroupTranslateOptions, GroupTranslateResult, ProviderDetection, QaFinding, TranslateResult } from '@bosdev/lexaflow-library'
import type { LexaflowConfig, RecoveryResult } from '@bosdev/lexaflow-library'
import { renderAcceptedEchoes, renderBatchEstimate, renderBatchRun, renderBatchSizeChanges, renderCollapsedForms, renderDroppedForms, renderRepairedEncoding, renderReviewFlagged, renderBudgetLine, renderEstimate, renderPendingGroups, renderStop, renderTranslatePending, renderUsage, reportContext, stopExitCode } from './report.js'
import { DEFAULT_QA_LIMIT, renderQaSummary, renderLeftoverWords } from './qa-report.js'
import type { JsonReporter } from './json-reporter.js'
import { commandError } from './errors.js'
import { EXIT_CODES } from './exit-codes.js'

const { OK, FAILED, USAGE, CHECK_UNRESOLVED, SIGINT } = EXIT_CODES

const required = (message: string) => ({ error: (issue: { input?: unknown }) => issue.input === undefined ? 'is required' : message })
const text = z.string(required('expected a value')).refine(value => value.trim().length > 0, 'must not be empty')
const list = z.string(required('expected a comma-separated list')).transform(value => value.split(',').map(item => item.trim()))
  .pipe(z.array(text).min(1, 'expected a comma-separated list')).transform(values => [...new Set(values)])
const money = z.string().regex(/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i, 'expected a positive number')
  .transform(Number).pipe(z.number().finite().positive('expected a positive number'))
/** Minutes to wait for a batch: positive, at most 30 days */
const minutes = z.string().regex(/^(?:\d+(?:\.\d+)?|\.\d+)$/, 'expected a positive number of minutes').transform(Number)
  .pipe(z.number().finite().positive('expected a positive number of minutes').max(30 * 24 * 60, 'at most 43200 minutes (30 days)'))
const integer = z.string().regex(/^\d+$/, 'expected a non-negative integer').transform(Number).pipe(z.number().int().nonnegative())
const positiveInteger = z.string().regex(/^\d+$/, 'expected a positive integer').transform(Number).pipe(z.number().int().positive('expected a positive integer'))
const common = {
  config: text.optional(), json: z.boolean().optional(),
  verbose: z.boolean().optional(), quiet: z.boolean().optional(),
}
type IssueContext = z.core.$RefinementCtx<unknown>
function refineLogLevel(options: { verbose?: boolean; quiet?: boolean }, context: IssueContext): void {
  if (options.verbose && options.quiet) context.addIssue({ code: 'custom', message: 'Choose either --verbose or --quiet' })
}
const selection = { locales: list.optional(), keys: text.optional() }
/** Built-in adapters selectable with --provider */
const ADAPTERS = ['ai', 'deepl'] as const
const provider = { provider: z.enum(ADAPTERS).optional(), aiProvider: z.enum(AI_PROVIDER_NAMES).optional(), aiModel: text.optional() }
const TranslateSchema = z.strictObject({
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
const StatusSchema = z.strictObject({ ...common, locales: list.optional() })
const ValidateSchema = z.strictObject(common)
const AdoptSchema = z.strictObject({ ...common, locales: list, dry: z.boolean().optional(), resetLock: z.boolean().optional(), origin: z.enum(['baseline', 'machine']).optional() })
const QaSchema = z.strictObject({
  ...common, ...selection, since: text.optional(), baseline: text.optional(), writeBaseline: text.optional(),
  limit: integer.optional(), all: z.boolean().optional(), includeReviewed: z.boolean().optional(),
}).superRefine((options, context) => {
  if (options.since !== undefined && (options.baseline !== undefined || options.writeBaseline !== undefined)) {
    context.addIssue({ code: 'custom', message: '--since cannot be combined with --baseline or --write-baseline' })
  }
  if (options.limit !== undefined && options.all) context.addIssue({ code: 'custom', message: 'Choose either --limit or --all' })
})
const ReviewSchema = z.strictObject({
  ...common, ...selection, ...provider,
  checks: list.pipe(z.array(z.enum(REVIEW_CHECKS))).optional(), baseline: text.optional(),
  dry: z.boolean().optional(), maxCost: money.optional(), recheck: z.boolean().optional(),
  minSeverity: z.enum(['info', 'warning']).optional(), nonInteractive: z.boolean().optional(),
}).superRefine(refineLogLevel)
const MergeSchema = z.strictObject({ ...common, sources: z.array(text).min(1), dry: z.boolean().optional() })
const ImportSchema = z.strictObject({
  ...common, format: z.enum(['vue-i18n', 'nuxt-i18n', 'i18next']), input: text, output: text, locale: text.optional(),
})
const GLOSSARY_EXTENSIONS = new Set(['.json', '.json5', '.yaml', '.yml'])
const GlossarySuggestSchema = z.strictObject({
  ...common, locales: list, out: text.refine(file => GLOSSARY_EXTENSIONS.has(extname(file).toLowerCase()), 'must end in .json, .json5, .yaml or .yml'),
  fromGlossary: text.optional(), referenceMode: z.enum(GLOSSARY_REFERENCE_MODES).optional(),
  maxTerms: positiveInteger.default(DEFAULT_MAX_TERMS), wrap: z.boolean().optional(), maxCost: money.optional(), dry: z.boolean().optional(),
})
const ProviderSchema = z.strictObject({ ...common, list: z.boolean().optional() })
const SetupGitSchema = z.strictObject({ ...common, command: text.optional() })
const RecoverSchema = z.strictObject({ ...common, dryRun: z.boolean().optional() })
const NOTHING_TO_RECOVER = 'No interrupted transaction.'

/** The fields of a library TransactionInspection that `recover` reports */
export interface RecoveryInspection {
  journalPath: string
  ownerStatus: 'guarded' | 'released' | 'unknown'
  outcome: 'before' | 'after'
  resources: ReadonlyArray<{ resource: { path: string } }>
}

export interface GroupEngineFactoryRequest {
  config?: string
  cwd: string
  provider?: string
  aiProvider?: AiProvider
  aiModel?: string
  /** The command needs a provider when it finds work: resolve the provider selection before any work starts */
  requireAiProvider: boolean
  nonInteractive: boolean
}
export interface GroupCommandContext { engine: GroupEngine; sourceLocale: string; config?: LexaflowConfig }
export interface GitSetupResult { pattern: string; attributesAdded: boolean }
export interface GroupedCommandDependencies {
  engineFactory(request: GroupEngineFactoryRequest): Promise<GroupCommandContext>
  importCatalog: GroupImportCatalog
  reporter: JsonReporter
  baseline?: {
    read(file: string): Promise<ReadonlySet<string>>
    write(file: string, findings: readonly QaFinding[]): Promise<void>
  }
  /** Writes a glossary file atomically */
  writeFile?(file: string, content: string): Promise<void>
  providerStatus?(request: { configFile?: string; cwd: string }): Promise<AiProviderStatus>
  pickProvider?(detections: ProviderDetection[], options: { cwd: string; current?: AiProvider }): Promise<AiProvider | undefined>
  /** stdin and stdout are terminals */
  interactive?(): boolean
  setupGit?(cwd: string, lockFile: string, command?: string): GitSetupResult | undefined
  recovery?: {
    inspect(context: { config: LexaflowConfig; cwd: string }): Promise<RecoveryInspection | null>
    recover(context: { config: LexaflowConfig; cwd: string }, control: { signal?: AbortSignal }): Promise<RecoveryResult>
  }
  fileExists?(file: string): boolean
  globalConfig?: string
  env?: NodeJS.ProcessEnv
  cwd?: string
  executionControl?: GroupExecutionControl
}

function optionName(key: PropertyKey): string {
  return key === 'sources' ? '<sources>' : `--${String(key).replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)}`
}

/** Option names and zod messages; the rejected values are never quoted. */
function formatOptionIssues(issues: readonly z.core.$ZodIssue[]): string {
  return issues.map(issue => {
    if (issue.code === 'unrecognized_keys') return `Unknown option ${issue.keys.map(optionName).join(', ')}`
    const [key] = issue.path
    return key === undefined ? issue.message : `${optionName(key)}: ${issue.message}`
  }).join('\n')
}

function translateExit(result: TranslateResult & { cancelled?: true; deadlineExceeded?: true }, options: GroupTranslateOptions): number {
  if (result.cancelled) return SIGINT
  if (result.deadlineExceeded) return FAILED
  if (result.stopped) return stopExitCode(result.stopped)
  if ('diagnostics' in result && Array.isArray(result.diagnostics) && result.diagnostics.some(diagnostic => typeof diagnostic === 'object' && diagnostic !== null && 'severity' in diagnostic && diagnostic.severity === 'error')) return FAILED
  if (result.failed > 0) return FAILED
  if (options.check) return result.pending > 0 ? CHECK_UNRESOLVED : OK
  if (!options.dry && result.pending > 0) return FAILED
  if (options.ci && result.translated > 0) return CHECK_UNRESOLVED
  if (options.ci && result.errors.length > 0) return FAILED
  return OK
}
function reviewExit(result: GroupReviewResult): number {
  if (result.cancelled) return SIGINT
  if (result.deadlineExceeded) return FAILED
  if (result.stopped) return stopExitCode(result.stopped)
  return result.locales.some(locale => locale.failed > 0) || result.diagnostics?.some(diagnostic => diagnostic.severity === 'error') ? FAILED : OK
}

const ResultDiagnosticsSchema = z.object({ diagnostics: z.array(z.object({ code: z.string(), message: z.string(), file: z.string().optional() })).optional() })
const TermMapSchema = z.record(z.string(), z.string())

function sortedTerms(entries: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(entries).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
}

export function renderProviderTable(detections: ProviderDetection[], selection: AiProviderStatus['selection']): string[] {
  const rows = [
    ['Provider', 'Kind', 'State', 'Hint'],
    ...detections.map(detection => [detection.provider, detection.kind, detection.state, detection.hint ?? '']),
  ]
  const widths = [0, 1, 2].map(column => Math.max(...rows.map(row => row[column]!.length)))
  const lines = rows.map(row => row
    .map((cell, column) => (column < widths.length ? cell.padEnd(widths[column]!) : cell))
    .join('  ')
    .trimEnd())
  lines.push('', selection ? `Current: ${selection.provider} (${selection.source})` : 'Current: none')
  return lines
}

interface CommandOutcome { result: unknown; code: number; terminal: string }
export function createGroupedCommandHandlers(dependencies: GroupedCommandDependencies) {
  const { reporter } = dependencies
  const cwd = resolve(dependencies.cwd ?? process.cwd())
  const env = dependencies.env ?? process.env
  const fileExists = dependencies.fileExists ?? existsSync
  async function run(work: () => Promise<CommandOutcome | { code: number }>): Promise<number> {
    let outcome: CommandOutcome | { code: number }
    try { outcome = await work() }
    catch (error) {
      if (!(error instanceof ExecutionCleanupError) || error.result === undefined) return reporter.error(error)
      const result = error.result
      outcome = { result, code: FAILED, terminal: 'translated' in result ? translationSummary(result) : reviewSummary(result, undefined, undefined, false) }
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
    if (!result.success) throw commandError('INVALID_OPTIONS', formatOptionIssues(result.error.issues))
    return result.data
  }
  /** Subcommand or global --config, then LEXAFLOW_CONFIG; an explicit path must exist. */
  function configFile(options: { config?: string }): string | undefined {
    const config = options.config ?? dependencies.globalConfig ?? (env.LEXAFLOW_CONFIG?.trim() ? env.LEXAFLOW_CONFIG : undefined)
    if (config === undefined) return undefined
    const file = resolve(cwd, parse(text, config))
    if (!fileExists(file)) throw { ...commandError('CONFIG_NOT_FOUND', `Config file does not exist: ${file}`), file }
    return config
  }
  function context(options: { config?: string; provider?: string; aiProvider?: AiProvider; aiModel?: string; nonInteractive?: boolean; ci?: boolean }, requireAiProvider: boolean) {
    return dependencies.engineFactory({
      config: configFile(options), cwd, provider: options.provider, aiProvider: options.aiProvider, aiModel: options.aiModel,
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
    const path = resolve(cwd, file)
    try { return await baselineIO().read(path) }
    catch { throw { ...commandError('BASELINE_INVALID', `Baseline file could not be read or validated: ${path}`), file: path } }
  }
  async function writeBaseline(file: string, findings: readonly QaFinding[]): Promise<void> {
    const path = resolve(cwd, file)
    try { await baselineIO().write(path, findings) }
    catch { throw { ...commandError('WRITE_FAILED', `QA baseline could not be written: ${path}`, FAILED), file: path } }
  }
  function readGlossaryFile(path: string, locales: readonly string[]): { glossary: Glossary; flat: boolean } {
    if (!fileExists(path)) return { glossary: {}, flat: false }
    const invalid = (message: string) => ({ ...commandError('GLOSSARY_INVALID', `${path}: ${message}`), file: path })
    let content: unknown
    try { content = parseSourceFile(path, readFileSync(path, 'utf8')) }
    catch { throw invalid('cannot be read or parsed') }
    const wrapped = z.record(z.string(), TermMapSchema).safeParse(content)
    if (wrapped.success) return { glossary: wrapped.data, flat: false }
    const flat = TermMapSchema.safeParse(content)
    if (flat.success && locales.length === 1) return { glossary: { [locales[0]!]: flat.data }, flat: true }
    if (flat.success) throw invalid('a flat { "<term>": "<translation>" } file needs exactly one locale')
    throw invalid('expected { "<term>": "<translation>" } or { "<locale>": { "<term>": "<translation>" } }')
  }
  function available<T>(value: T | undefined, name: string): T {
    if (value === undefined) throw commandError('INTERNAL_ERROR', `${name} is unavailable.`, FAILED)
    return value
  }
  function interactive(): boolean {
    return dependencies.interactive?.() ?? (process.stdin.isTTY === true && process.stdout.isTTY === true)
  }

  return {
    translate: (input: unknown) => run(async () => {
      const options = parse(TranslateSchema, input)
      if (options.watch && (options.json || reporter.json)) throw commandError('INVALID_OPTIONS', '--json cannot be combined with --watch')
      const { engine, config } = await controlledContext(options, !options.check && !options.dry)
      const batchAction = options.batchCancel || options.batchDiscard || options.batchDiscardPending
      if ((options.batchTimeout !== undefined || options.batchAdopt !== undefined) && !batchAction && options.batch !== true && config?.ai?.batch !== true) {
        throw commandError('INVALID_OPTIONS', '--batch-timeout and --batch-adopt need --batch (or ai.batch: true)')
      }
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
          return { code: OK }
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
      return { result, code: result.isValid ? OK : USAGE, terminal: `${result.errors.length} errors, ${result.warnings.length} warnings` }
    }),
    status: (input: unknown) => run(async () => {
      const options = parse(StatusSchema, input)
      const { engine } = await context(options, false)
      const result = await engine.status({ locales: options.locales })
      return { result, code: OK, terminal: result.locales.map(locale => [`${locale.locale}: ${locale.translated} present, ${locale.missing} missing, ${locale.outdated} outdated, ${locale.outdatedProtected ? `${locale.outdatedProtected} outdated hand-written (kept), ` : ''}${locale.drifted} drifted, ${locale.coverage}% coverage${locale.handWritten ? ' (hand-written)' : ''}`, ...renderPendingGroups(locale.locale, locale.pendingGroups ?? [], locale.pendingGroupsOmitted)].join('\n')).join('\n') || 'No target locales' }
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
      return { result, code: result.invalid > 0 || result.diagnostics.some(diagnostic => diagnostic.severity === 'error') ? FAILED : OK, terminal: lines.join('\n') || 'No adoption work' }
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
      for (const check of new Set(shown.map(finding => finding.check))) {
        const findings = shown.filter(finding => finding.check === check)
        const listed = options.all ? findings : findings.slice(0, options.limit ?? DEFAULT_QA_LIMIT)
        lines.push(`${check} (${findings[0]!.severity}, ${findings.length})`)
        for (const finding of listed) lines.push(`[${finding.locale}] ${finding.namespace ? `${finding.namespace}::` : ''}${finding.key}: ${finding.message}`, `  source: ${finding.source}`, `  target: ${finding.target}`)
        if (listed.length < findings.length) lines.push(`... ${findings.length - listed.length} more (--all lists them)`)
      }
      const validation = result.diagnostics.length
      if (validation > 0) lines.push(`The totals include ${validation} message validation ${validation === 1 ? 'diagnostic' : 'diagnostics'} (see the log)`)
      lines.push(`${result.errors} errors, ${result.warnings} warnings, ${result.infos} info`)
      return { result: report, code: failed ? FAILED : OK, terminal: lines.join('\n') }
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
        if (separator < 1) throw commandError('INVALID_OPTIONS', 'Lock sources must use <file>=<namespace>')
        return { file: parse(text, source.slice(0, separator)), namespace: source.slice(separator + 1) }
      })
      const { engine } = await context(options, false)
      const result = await engine.mergeLocks({ sources, dry: options.dry })
      return { result, code: result.diagnostics?.some(diagnostic => diagnostic.severity === 'error') ? FAILED : OK, terminal: `${result.added} added, ${result.unchanged} unchanged, ${result.conflicts.length} conflicts` }
    }),
    import: (input: unknown) => run(async () => {
      const options = parse(ImportSchema, input)
      const result = await dependencies.importCatalog({ format: options.format, input: options.input, output: options.output, locale: options.locale, cwd })
      return { result, code: result.diagnostics.some(diagnostic => diagnostic.severity === 'error') ? FAILED : OK, terminal: `${result.imported} imported${result.written ? '' : ', unchanged'}` }
    }),
    glossarySuggest: (input: unknown) => run(async () => {
      const options = parse(GlossarySuggestSchema, input)
      const out = resolve(cwd, options.out)
      const { engine, config } = await context(options, !options.dry)
      const file = readGlossaryFile(out, options.locales)
      const existing = file.glossary
      let result
      try {
        result = await engine.suggestGlossary({
          locales: options.locales, existing, maxTerms: options.maxTerms,
          ...(options.fromGlossary ? { fromGlossary: options.fromGlossary } : {}),
          ...(options.referenceMode ? { referenceMode: options.referenceMode } : {}),
          ...(options.maxCost === undefined ? {} : { maxCost: options.maxCost }),
          ...(options.dry ? { dry: true } : {}),
        })
      } catch (error) {
        const usage = getAdapterErrorUsage(error)
        if (usage) await reporter.log(renderUsage({ perLocale: {}, total: usage }, reportContext(config, usage.model, usage.billing)))
        throw error
      }
      await reporter.log(`${result.terms.length} candidate term(s)${options.fromGlossary ? ` from the ${options.fromGlossary} glossary` : ' from the source'}`)
      for (const error of result.errors) await reporter.log(`[${error.locale}] ${error.term}: ${error.error}`)
      for (const warning of result.warnings) await reporter.log(`Warning: ${warning}`)
      const lines: string[] = []
      const report = result.usage ?? result.estimate
      if (report) {
        const usageContext = reportContext(config, report.total.model, report.total.billing)
        if (result.usage) lines.push(renderUsage(result.usage, usageContext))
        if (result.estimate) lines.push(renderEstimate(result.estimate, usageContext))
      }
      const added = Object.entries(result.added)
      let written = false
      if (options.dry) lines.push(`Dry run: ${result.pending} term(s) to translate; nothing sent, ${options.out} not written`)
      else if (added.length > 0) {
        // Entries of ai.glossary stay in the config; only the file's entries and new suggestions are written
        const glossary: Glossary = { ...existing }
        for (const [locale, entries] of added) glossary[locale] = sortedTerms({ ...entries, ...existing[locale] })
        const flat = options.locales.length === 1 && !options.wrap && (file.flat || Object.keys(existing).length === 0)
        const content = serializeSourceFile(out, flat ? glossary[options.locales[0]!] ?? {} : glossary)
        try { await available(dependencies.writeFile, 'File writing')(out, content) }
        catch { throw { ...commandError('WRITE_FAILED', `Glossary file could not be written: ${out}`, FAILED), file: out } }
        written = true
        lines.push(`Wrote ${options.out}: ${added.map(([locale, entries]) => `${locale} +${Object.keys(entries).length}`).join(', ')}. Review it, then import it as ai.glossary.`)
      } else lines.push(`Nothing to add; ${options.out} unchanged`)
      if (result.stopped) lines.push(`${result.stopped.message}. ${result.stopped.pending} term(s) pending.`)
      const code = options.dry ? OK : result.stopped ? stopExitCode(result.stopped) : result.errors.length > 0 ? FAILED : OK
      return { result: { ...result, file: out, written }, code, terminal: lines.join('\n') }
    }),
    provider: (input: unknown) => run(async () => {
      const options = parse(ProviderSchema, input)
      const list = options.list === true || options.json === true
      if (!list && !interactive()) throw commandError('AI_PICKER_NOT_TTY', 'The provider picker needs a terminal. Use "lexaflow provider --list" to see detections.')
      const status = await available(dependencies.providerStatus, 'Provider detection')({ configFile: configFile(options), cwd })
      const { detections, selectionError } = status
      if (list) {
        if (selectionError !== undefined && !reporter.json) await reporter.log(selectionError)
        return {
          result: { detections, selection: status.selection, ...(selectionError === undefined ? {} : { error: selectionError }) },
          code: selectionError === undefined ? OK : USAGE,
          terminal: renderProviderTable(detections, status.selection).join('\n'),
        }
      }
      if (selectionError !== undefined) await reporter.log(selectionError)
      const picked = await available(dependencies.pickProvider, 'Provider picker')(detections, { cwd: status.configDir, ...(status.selection ? { current: status.selection.provider } : {}) })
      if (picked === undefined) return { code: SIGINT }
      if (status.selection?.source === 'env' && status.selection.provider !== picked) {
        await reporter.log(`LEXAFLOW_AI_PROVIDER=${status.selection.provider} still overrides this choice in the current shell.`)
      }
      return { code: OK }
    }),
    setupGit: (input: unknown) => run(async () => {
      const options = parse(SetupGitSchema, input)
      const { config } = await context(options, false)
      const lockFile = available(config, 'Config').lockFile
      const setup = available(dependencies.setupGit, 'Git setup')(cwd, lockFile, options.command)
      if (!setup) throw commandError('NOT_A_GIT_REPOSITORY', `Not inside a git repository: ${cwd}`)
      return { result: setup, code: OK, terminal: `${setup.attributesAdded ? 'Added' : 'Kept'} "${setup.pattern} merge=lexaflow" in .gitattributes; registered the lexaflow merge driver in the local git config` }
    }),
    recover: (input: unknown) => run(async () => {
      const options = parse(RecoverSchema, input)
      const { config } = await context(options, false)
      const recovery = available(dependencies.recovery, 'Transaction recovery')
      const target = { config: available(config, 'Config'), cwd }
      if (options.dryRun) {
        const inspection = await recovery.inspect(target)
        if (inspection === null) return { result: { pending: false }, code: OK, terminal: NOTHING_TO_RECOVER }
        const resources = inspection.resources.map(entry => entry.resource.path)
        return {
          result: { pending: true, outcome: inspection.outcome, ownerStatus: inspection.ownerStatus, journalPath: inspection.journalPath, resources },
          code: OK,
          terminal: [`Interrupted transaction (${inspection.journalPath}), owner ${inspection.ownerStatus}; recovery rolls ${inspection.outcome === 'after' ? 'forward' : 'back'}:`, ...resources.map(path => `  ${path}`)].join('\n'),
        }
      }
      const control = createExecutionControl(dependencies.executionControl)
      try {
        const result = await recovery.recover(target, { signal: control.signal })
        return { result, code: OK, terminal: result.recovered ? `Recovered the interrupted transaction (${result.outcome === 'after' ? 'rolled forward' : 'rolled back'}).` : NOTHING_TO_RECOVER }
      } finally { control.dispose() }
    }),
  }
}

function translationSummary(result: TranslateResult, config?: LexaflowConfig, maxCost?: number): string {
  const lines = [`${result.translated} translated, ${result.pending} pending, ${result.failed} failed`, ...renderTranslatePending(result)]
  if (result.cancelled) lines.push('Run cancelled.')
  if (result.deadlineExceeded) lines.push('Run deadline exceeded.')
  if (result.handWritten?.length) lines.push(`Hand-written: ${result.handWritten.join(', ')} (only missing and source-changed values are translated)`)
  if (result.outdatedProtected) lines.push(`${result.outdatedProtected} outdated hand-written value(s) kept; update them by hand or adopt them`)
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
