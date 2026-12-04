import { createProviderReceipt, clearProviderReceipt, hasProviderReceipt, unknownProviderCost, uncertainProviderCost } from './provider-receipt.js'
import { severityFor, validateTargetLocales } from './locale-list.js'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { z } from 'zod'
import { parseGroupedDocument, renderGroupedMessage, renderSourceGroupedMessage, type RuntimeValue } from '../emitters/grouped.js'
import { escapeVueI18nLiteral } from '../emitters/utils.js'
import { canonicalResourceCache, canonicalWriteResource, withWriteResources, type WriteLease } from '../lock/coordinator.js'
import { recoverPendingTransaction } from '../lock/recovery.js'
import { commitGroupTransaction, isReservedTransactionResource, transactionJournalPath, TransactionError, type GroupTransactionPlan, type RuntimeTransactionOutput, type TransactionOutput, type TransactionSnapshot } from '../lock/transaction.js'
import { emptyGroupLock } from '../lock/v8-codec.js'
import type { TargetState } from '../lock/v8-schema.js'
import type { AdapterEstimate, TranslationAdapter, TranslateBatchRequest } from '../types/adapter.js'
import { GroupConfigSchema, type GroupConfig, type GroupEngineServices, type TranslateOptions, type TranslateResult } from '../types/group-engine.js'
import type { RuntimeGroup } from '../types/runtime-group.js'
import type { QaCheck } from '../types/qa.js'
import type { OutputSnapshot } from './output-snapshot.js'
import type { MessageWorkPlan, OrphanGroup } from '../types/work-planner.js'
import { createEntryId, parseGroupId } from '../utils/identity.js'
import { acceptedGroupChecks, reviewPolicyHash, withAcceptedGroupChecks } from '../lock/review-policy.js'
import { canResolveMeaningConflict, resolveGroupReviewPolicy } from '../api/group-engine.js'
import { OUTPUT_PATH_PRESETS, renderPathPattern } from '../utils/path-pattern.js'
import { createLogger } from '../utils/logger.js'
import { providerSetupDiagnostic, RunStoppedError } from './errors.js'
import { batchStatePath, BatchStateError, readBatchState } from './batch-state.js'
import { createExecutionControl, isExecutionStopped, type ExecutionControl, type ExecutionControlOptions } from './execution-control.js'
import { captureGroupedCleanup, finishGroupedCleanup, type GroupedCleanupState } from './grouped-cleanup.js'
import { readInspectionSnapshot } from './inspection-snapshot.js'
import { pluralProfileForGroup, validateCandidateGroup } from './message-gate.js'
import { admitCandidate, restoreMemberAnswer } from './checks/admission.js'
import { UnresolvedMeaningSchema, MessageDiagnosticSchema, type MeaningConflict, type MessagePolicy } from '../types/message-gate.js'
import { listPendingGroups } from './pending-groups.js'
import { errorMessage, isolateWriteFailures, type WriteFailure } from './write-isolation.js'
import { groupInputHash } from './runtime-groups.js'
import { planSourceArtifacts } from './source-artifacts.js'
import { splitPipePluralForms, tokenize } from './tokenizer.js'
import { consistencyIndexForLocale, leftoverIndexForLocale, unchangedInOtherLocales } from './qa.js'
import { localeLanguage } from './locale-language.js'
import { REVIEW_CHECKS } from './review-memory.js'
import { planMessageWork } from './work-planner.js'
import { unreadableLockReplaced } from './lock-reset.js'
import { getOperationUsage, getErrorUsage, priorSpend, sumUsage, totalEstimate } from './usage.js'

export interface GroupedPipelineContext {
  config: unknown
  sources: readonly { file: string; namespace: string }[]
  cwd?: string
  configFiles?: readonly string[]
  createAdapter?: (config: GroupConfig, control?: ExecutionControlOptions) => TranslationAdapter | Promise<TranslationAdapter>
  adapter?: TranslationAdapter
  estimateOffline?: (request: TranslateBatchRequest, config: GroupConfig) => Promise<AdapterEstimate>
  transactionBarrier?: GroupTransactionPlan['barrier']
}

const hash = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')
const logger = createLogger('engine')
const pair = (group: { id: string; locale: string }) => JSON.stringify([group.id, group.locale])
const EstimateSchema = z.object({
  requests: z.number().int().nonnegative(), inputTokens: z.number().nonnegative().nullable(), outputTokens: z.number().nonnegative().nullable(),
  cacheReadTokens: z.number().nonnegative().nullable().optional(),
  costUsd: z.number().nonnegative().nullable(), paidEquivalentUsd: z.number().nonnegative().nullable(), model: z.string(),
  billing: z.enum(['free', 'paid', 'subscription']).optional(),
  batch: z.object({ requests: z.number().int().nonnegative(), paidEquivalentUsd: z.number().nonnegative().nullable() }).optional(),
  range: z.object({ low: z.number().nonnegative().nullable(), mid: z.number().nonnegative().nullable(), high: z.number().nonnegative().nullable(),
    calibrated: z.boolean(), calibrationItems: z.number().nonnegative().optional() }).optional(),
})
const ResponseSchema = z.object({
  translations: z.array(z.object({ id: z.string(), translatedValue: z.string() })),
  errors: z.array(z.object({ id: z.string(), error: z.string() })).optional(),
  billedCharacters: z.number().int().nonnegative().optional(),
  acceptedEchoes: z.number().int().nonnegative().optional(),
  acceptedEchoIds: z.array(z.string()).optional(),
  reviewFlagged: z.object({ flagged: z.number().int().nonnegative(), total: z.number().int().nonnegative() }).optional(),
  unresolvedMeaning: z.array(UnresolvedMeaningSchema).optional(),
  reviewAccepted: z.array(z.object({ id: z.string(), checks: z.array(z.string()) })).optional(),
  batchSizeChanges: z.array(z.object({ afterBatch: z.number().int().nonnegative(), from: z.number().positive(), to: z.number().positive() })).optional(),
  collapsedForms: z.number().int().positive().optional(),
  droppedForms: z.number().int().positive().optional(),
  repairedEncoding: z.number().int().positive().optional(),
  diagnostics: z.array(MessageDiagnosticSchema).optional(),
})
const ReviewCheckSchema = z.enum(REVIEW_CHECKS)
const snapshotOf = (file: string, bytes: Uint8Array | null): TransactionSnapshot => ({ file, hash: bytes === null ? null : hash(bytes) })
async function bytesAt(file: string): Promise<Uint8Array | null> {
  try { return await readFile(file) }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null
    throw error
  }
}
function outputPath(config: GroupConfig, locale: string, namespace: string): string {
  return resolve(renderPathPattern(config.output.path ?? OUTPUT_PATH_PRESETS[config.output.namespaceMode], { outputDir: config.outputDir, locale, namespace }))
}
/** Policy of the write gate for generated values; admission uses the same one */
export function generatedValuePolicy(config: GroupConfig, producer: 'translation' | 'review' = 'translation'): MessagePolicy & { producer: 'translation' | 'review' } {
  return { producer, htmlMessages: config.validation.htmlMessages, qa: config.qa }
}

/** Admission of answers by member id: each group's answers with the write gate's policy */
function admitterFor(groups: readonly RuntimeGroup[], config: GroupConfig): NonNullable<TranslateBatchRequest['admit']> {
  const owner = new Map(groups.flatMap(group => group.members.map(member => [member.id, group] as const)))
  return (answers, producer) => {
    const byGroup = new Map<RuntimeGroup, Map<string, string>>()
    for (const [id, answer] of answers) {
      const group = owner.get(id)
      if (group === undefined) continue
      const own = byGroup.get(group) ?? new Map<string, string>()
      byGroup.set(group, own.set(id, answer))
    }
    return new Map([...byGroup].flatMap(([group, own]) => {
      const result = admitCandidate({ group, answers: own, policy: generatedValuePolicy(config, producer) })
      return [...own.keys()].map(id => [id, result] as const)
    }))
  }
}

function requestFor(groups: readonly RuntimeGroup[], config: GroupConfig, skipReview: boolean, control?: ExecutionControlOptions, batch = false): TranslateBatchRequest {
  const texts = new Map<string, TranslateBatchRequest['texts'][number]>()
  for (const group of groups) for (const member of group.members) {
    const entry = member.entry
    const value = tokenize(entry.value, config.interpolation, { protectVueI18nSyntax: group.render.format !== 'i18next' }).tokenized
    texts.set(member.id, {
      id: member.id, key: entry.key, value,
      ...(group.render.format === 'i18next' ? {} : {
        pluralProfile: pluralProfileForGroup(group), countVariables: group.render.countVariables,
        ...(entry.pluralForm === undefined ? {} : { pluralFormIndex: group.members.indexOf(member) }),
      }),
      ...(entry.context === undefined ? {} : { context: entry.context }),
      ...(entry.example === undefined ? {} : { example: entry.example }),
      ...(entry.note === undefined ? {} : { note: entry.note }),
      ...(entry.maxLength === undefined ? {} : { maxLength: entry.maxLength }),
      ...(entry.pluralForm === undefined ? {} : { pluralForm: entry.pluralForm }),
      ...(entry.contextVariant === undefined ? {} : { contextVariant: entry.contextVariant }),
      ...(member.recipe === 'clone-other' ? { generated: true } : {}),
      ...(entry.pluralForm !== undefined || group.render.format === 'i18next' ? {} : {
        pipePluralForms: group.render.targetForms,
        ...(group.requiredForms.length ? { pipePluralCategories: group.requiredForms } : {}),
        ...(group.countMessage ? { countMessage: true } : {}),
      }),
    })
  }
  const targetPluralForms = [...new Set(groups.flatMap(group => group.requiredForms))]
  return { texts: [...texts.values()], sourceLocale: config.sourceLocale, targetLocale: groups[0]?.locale ?? '', skipReview, admit: admitterFor(groups, config),
    ...(batch ? { batch: true } : {}),
    ...(control === undefined ? {} : { signal: control.signal, deadlineAt: control.deadlineAt, shutdownTimeoutMs: control.shutdownTimeoutMs }),
    ...(targetPluralForms.length ? { targetPluralForms } : {}) }
}

function memberOutputValues(group: RuntimeGroup, value: string): Map<string, string> {
  if (group.members.length === 1) return new Map(group.members.map(member => [member.id, value]))
  const parts = splitPipePluralForms(value)
  if (parts.length !== group.members.length && !(parts.length === 1 && group.countMessage)) return new Map()
  return new Map(group.members.flatMap((member, index) => {
    const part = parts[parts.length === 1 ? 0 : index]
    return part === undefined ? [] : [[member.id, part.trim()]]
  }))
}

function inlineReviewCatalogs(config: GroupConfig, groups: readonly RuntimeGroup[], outputs: readonly OutputSnapshot[]) {
  const observed = new Map(outputs.flatMap(output => output.groups.map(group => [pair(group), group] as const)))
  return new Map(config.targetLocales.map(locale => {
    const definitions = groups.filter(group => group.locale === locale)
    const entries = definitions.flatMap(group => group.members.map(member => member.entry))
    const values = new Map<string, string>()
    for (const group of definitions) {
      const value = observed.get(pair(group))?.observedValue
      if (value !== undefined) for (const [id, member] of memberOutputValues(group, value)) values.set(id, member)
    }
    const byId = new Map(definitions.flatMap(group => group.members.map(member => [member.id, { group, member }] as const)))
    return [locale, { entries, values, byId }] as const
  }))
}

function addInlineReviewEvidence(request: TranslateBatchRequest, config: GroupConfig, catalogs: ReturnType<typeof inlineReviewCatalogs>, target: (group: RuntimeGroup) => TargetState | undefined): void {
  if (config.ai?.review !== 'flagged' || request.skipReview) return
  const catalog = catalogs.get(request.targetLocale)
  if (!catalog) return
  const output = { ...(config.outputFormat === 'i18next' ? { prefix: '{{', suffix: '}}' } : { prefix: '{', suffix: '}' }),
    pipePlurals: config.outputFormat !== 'i18next', protectVueI18nSyntax: config.outputFormat !== 'i18next', escapeLiteral: escapeVueI18nLiteral }
  const ctx = { sourceLocale: config.sourceLocale, targetLocale: request.targetLocale, sourceInterpolation: config.interpolation,
    output, glossary: config.ai.glossary, qa: config.qa ?? {}, entryIdentity: createEntryId }
  const otherTargets = (id: string) => [...catalogs].flatMap(([locale, other]) => locale === request.targetLocale
    || localeLanguage(locale) === localeLanguage(config.sourceLocale) ? [] : other.values.get(id) ?? [])
  if (localeLanguage(request.targetLocale) !== localeLanguage(config.sourceLocale) && severityFor(config.qa, 'leftover', request.targetLocale) !== 'off') {
    request.leftover = { index: leftoverIndexForLocale(catalog.entries, catalog.values, ctx), otherTargets }
  }
  if (severityFor(config.qa, 'inconsistent', request.targetLocale) !== 'off' || severityFor(config.qa, 'unchanged', request.targetLocale) !== 'off') {
    request.consistency = consistencyIndexForLocale(catalog.entries, catalog.values, ctx)
  }
  if (severityFor(config.qa, 'unchanged', request.targetLocale) !== 'off') request.unchangedElsewhere = id => {
    const entry = catalog.byId.get(id)?.member.entry
    return entry === undefined ? { unchanged: 0, total: 0 } : unchangedInOtherLocales(entry, otherTargets(id), ctx)
  }
  const policyHash = reviewPolicyHash(resolveGroupReviewPolicy(config, request.targetLocale))
  request.reviewedChecks = (id, translation) => {
    const item = catalog.byId.get(id)
    if (!item || item.group.members.length !== 1) return new Set()
    const candidate = renderGroupedMessage(item.group, new Map([[id, restoreMemberAnswer(item.group, item.member, translation)]]))
    const gate = validateCandidateGroup(item.group, candidate, { producer: 'existing', htmlMessages: config.validation.htmlMessages })
    return acceptedGroupChecks(target(item.group), { valueHash: hash(candidate), inputHash: groupInputHash(item.group), policyHash, structurallyValid: gate.accepted })
  }
}

/** Default wait for a batch: the documented maximum processing time */
function batchTimeoutMs(options: TranslateOptions): number {
  return (options.batchTimeoutMinutes ?? 24 * 60) * 60_000
}

export function createGroupedTranslationService(context: GroupedPipelineContext): GroupEngineServices['translate'] {
  return options => runGroupedPipeline(context, options)
}

/** Internal v8 orchestration. Public engine selection stays independent. */
export async function runGroupedPipeline(context: GroupedPipelineContext, options: TranslateOptions = {}): Promise<TranslateResult> {
  const control = createExecutionControl(options)
  const cleanup: GroupedCleanupState<TranslateResult> = {}
  let failure: { error: unknown } | undefined
  try {
    const result = await runControlledPipeline(context, options, control, cleanup)
    cleanup.result = result
    return result
  } catch (error) { failure = { error }; throw error }
  finally {
    try { await finishGroupedCleanup(control, cleanup, failure) }
    finally { control.dispose() }
  }
}

async function runControlledPipeline(context: GroupedPipelineContext, options: TranslateOptions, control: ExecutionControl, cleanup: GroupedCleanupState<TranslateResult>): Promise<TranslateResult> {
  control.throwIfStopped()
  const started = Date.now()
  const cwd = resolve(context.cwd ?? process.cwd())
  const parsed = GroupConfigSchema.parse(context.config)
  validateTargetLocales('translate', options.locales, parsed.targetLocales)
  const config = { ...parsed, outputDir: resolve(cwd, parsed.outputDir), lockFile: resolve(cwd, parsed.lockFile) }
  const { sources, lockFile, configFiles, resources } = await groupedWriteResources(context, config, cwd)
  let partial: TranslateResult | undefined

  const execute = async (lease?: WriteLease): Promise<TranslateResult> => {
    if (lease !== undefined) await recoverPendingTransaction({ anchor: lockFile, projectLockPath: lockFile, resources, lease })
    const inspection = await readInspectionSnapshot({ config, sources, cwd, mode: options.resetLock ? 'lock-independent-validation' : 'require-current-lock', policy: { htmlMessages: config.validation.htmlMessages } })
    const originalLock = 'value' in inspection.lock ? inspection.lock.value : undefined
    const planningLock = originalLock ?? emptyGroupLock()
    const configSnapshots = await Promise.all(configFiles.map(async file => snapshotOf(file, await bytesAt(file))))
    const { groups } = inspection
    const invalidSources = new Set(groups.filter(group => !validateCandidateGroup(group, renderSourceGroupedMessage(group), {
      producer: 'source', htmlMessages: config.validation.htmlMessages,
    }).accepted).map(pair))
    const canonicalOutput = canonicalResourceCache()
    const sourceGroups = await Promise.all(inspection.sourceGroups.map(async group => ({ ...group, outputPath: await canonicalOutput(group.outputPath) })))
    const artifacts = await planSourceArtifacts(sourceGroups, inspection.sources.map(source => source.catalog), config)
    const canonicalResources = new Map(resources.map(file => [file, file]))
    for (const source of sources) canonicalResources.set(source.file, source.file)
    const outputFiles = new Set(inspection.outputs.map(output => output.file))
    const orphans: OrphanGroup[] = []
    const active = new Set(groups.map(pair))
    for (const [id, state] of Object.entries(planningLock.groups)) {
      const [namespace, path] = parseGroupId(id)
      for (const locale of Object.keys(state.targets)) {
        if (active.has(pair({ id, locale }))) continue
        const file = await canonicalOutput(outputPath(config, locale, namespace))
        // Historical locales/namespaces outside this loaded composition remain untouched.
        if (!outputFiles.has(file)) continue
        canonicalResources.set(file, file)
        orphans.push({ id, locale, file, path })
      }
    }
    const plan = planMessageWork({ lock: planningLock, lockFile, outputs: inspection.outputs,
      sourceFiles: sources.map(source => source.file), canonicalResources, sourceArtifacts: artifacts, orphans,
      preserveMeaningConflicts: !canResolveMeaningConflict(config, 'translate') }, groups, {
      mode: options.mode ?? config.translation.mode, humanEdits: options.includeAdopted ? options.humanEdits : options.humanEdits ?? config.translation.humanEdits,
      force: options.force, includeAdopted: options.includeAdopted, prune: options.prune, resetLock: options.resetLock,
      check: options.check, dry: options.dry, locales: options.locales, keys: options.keys, handWrittenLocales: config.handWrittenLocales,
    })
    const result: TranslateResult = {
      translated: 0, pending: plan.metrics.pending, outdatedProtected: plan.metrics.outdatedProtected, skipped: plan.metrics.skipped, failed: 0, errors: [], duration: 0,
      toTranslate: plan.metrics.toTranslate, protected: plan.metrics.protected, untracked: plan.metrics.untracked,
      invalid: plan.metrics.invalid, sourceFilesWritten: 0, diagnostics: plan.diagnostics,
      countPending: plan.metrics.countPending, handWritten: config.handWrittenLocales,
    }
    partial = result
    cleanup.result = result
    const stop = () => {
      if (result.cancelled || result.deadlineExceeded) return true
      try { control.throwIfStopped() }
      catch (error) {
        if (!isExecutionStopped(error)) throw error
        if (error.code === 'CANCELLED') result.cancelled = true
        else result.deadlineExceeded = true
        return true
      }
      return false
    }
    if (stop()) return { ...result, duration: Date.now() - started }
    let adapter: TranslationAdapter | undefined
    const ensureAdapter = async (): Promise<TranslationAdapter> => {
      if (adapter !== undefined) return adapter
      const created = context.adapter ?? await control.wait(Promise.resolve(context.createAdapter?.(config, control)))
      if (created === undefined) throw new Error('Eligible translation work requires an adapter factory')
      control.throwIfStopped()
      const status = await control.wait(created.checkStatus(control))
      if (!status.available) {
        const httpStatus = /^HTTP [1-5]\d{2}$/.exec(status.error ?? '')?.[0]
        throw new Error(httpStatus === undefined ? 'Translation adapter unavailable' : `Translation adapter unavailable (${httpStatus})`)
      }
      adapter = created
      return created
    }
    const batchMode = !options.check && (options.batch ?? config.ai?.batch) === true
    const stateFile = batchStatePath(lockFile)
    if (!options.check) {
      if ((batchMode || options.batchAction !== undefined) && config.ai?.provider !== undefined && config.ai.provider !== 'anthropic') {
        throw new BatchStateError('BATCH_UNSUPPORTED', 'Message Batches need ai.provider anthropic', stateFile)
      }
      const open = await readBatchState(stateFile)
      if (options.batchAction !== undefined) {
        if (options.dry) throw new BatchStateError('BATCH_UNSUPPORTED', '--batch-cancel and --batch-discard cannot run with --dry', stateFile)
        let message = 'No recorded batch'
        if (open !== undefined) {
          const support = (await ensureAdapter()).batch
          if (support === undefined) throw new BatchStateError('BATCH_UNSUPPORTED', 'Message Batches need ai.provider anthropic', stateFile)
          message = await control.wait(support.cancel({ stateFile, mode: options.batchAction, timeoutMs: batchTimeoutMs(options),
            ...(options.batchAdopt === undefined ? {} : { adopt: options.batchAdopt }), signal: control.signal, deadlineAt: control.deadlineAt, shutdownTimeoutMs: control.shutdownTimeoutMs }))
        }
        logger.info(message)
        result.batch = { submitted: 0, resumed: 0, replayable: 0, counts: { succeeded: 0, errored: 0, canceled: 0, expired: 0, dropped: 0, unused: 0 }, costUsd: 0, message }
        return { ...result, duration: Date.now() - started }
      }
      if (open !== undefined && !batchMode) {
        const message = 'A submitted Message Batch is recorded; rerun with --batch to resume it, or --batch-discard to drop it'
        if (!options.dry) throw new BatchStateError('BATCH_OPEN', message, stateFile)
        logger.warn(message)
      }
    }
    const maxCostUsd = options.maxCost ?? config.translation.maxCost
    const needsProvider = plan.actions.some(action => action.kind === 'translate' && !authoredBlank(action.group) && !invalidSources.has(pair(action.group)))
    if (!options.check && config.adapter === 'deepl' && maxCostUsd !== undefined && needsProvider) {
      result.stopped = { reason: 'budget', message: 'DeepL does not support a USD cap. No request was sent.', pending: result.pending }
    }
    if (!options.check && result.stopped === undefined && (options.dry || maxCostUsd !== undefined)) {
      const suppliedEstimate = context.estimateOffline === undefined ? context.adapter?.estimate?.bind(context.adapter) : undefined
      const estimateOffline: GroupedPipelineContext['estimateOffline'] = context.estimateOffline
        ?? (suppliedEstimate === undefined ? undefined : request => suppliedEstimate(request))
      if (estimateOffline !== undefined) {
        const estimates: Record<string, AdapterEstimate> = {}
        for (const locale of config.targetLocales) {
          const work = plan.actions.filter(action => action.kind === 'translate' && action.group.locale === locale && !authoredBlank(action.group)).map(action => action.group)
          if (work.length) {
            try {
              control.throwIfStopped()
              estimates[locale] = EstimateSchema.parse(await control.wait(estimateOffline(requestFor(work, config, config.handWrittenLocales.includes(locale), control, batchMode), config)))
            } catch (error) {
              if (isExecutionStopped(error)) throw error
              control.throwIfStopped()
              throw new Error('Offline translation estimate failed')
            }
          }
        }
        const total = totalEstimate(Object.values(estimates))
        if (total) result.estimate = { perLocale: estimates, total }
      }
      const estimate = result.estimate?.total
      if (maxCostUsd !== undefined && estimate !== undefined) {
        if (estimate.paidEquivalentUsd === null) {
          const unpriced = Object.values(result.estimate?.perLocale ?? {}).filter(value => value.paidEquivalentUsd === null)
          const message = `Cannot enforce maxCost: no price data for ${estimate.model}`
          if (unpriced.every(value => value.billing === 'subscription')) logger.warn(`${message}; continuing (subscription run)`)
          else result.stopped = { reason: 'budget', message, pending: result.pending }
        } else {
          const high = estimate.range?.high ?? estimate.paidEquivalentUsd
          const upTo = estimate.range?.high == null ? '' : 'up to '
          if (high > maxCostUsd) result.stopped = { reason: 'budget', message: `Estimate ${upTo}$${high.toFixed(2)} exceeds budget $${maxCostUsd.toFixed(2)}; nothing sent`, pending: result.pending }
        }
      }
    }
    if (options.check || options.dry || result.stopped !== undefined) {
      stop()
      const listed = options.check || options.dry ? listPendingGroups(plan.pending) : undefined
      return { ...result, ...listed && { pendingGroups: listed.groups, pendingGroupsOmitted: listed.omitted }, duration: Date.now() - started }
    }
    if (lease === undefined) throw new Error('Mutating pipeline requires a write lease')
    const values = new Map<string, string>()
    const attemptedGroups = new Set<string>()
    const committedGroups = new Set<string>()
    const failedGroups = new Set<string>()
    const meaningConflicts = new Map<string, MeaningConflict>()
    const plannedPending = new Set(plan.pending.map(pair))
    const fail = (group: RuntimeGroup, message: string) => {
      if (!attemptedGroups.has(pair(group))) return
      if (failedGroups.has(pair(group))) return
      failedGroups.add(pair(group))
      result.errors.push({ key: group.runtimeKey.map(String).join('.'), locale: group.locale, error: message })
    }
    const echoMembers = new Map<string, ReadonlySet<string>>()
    const unidentifiedEchoCounts = new Map<string, number>()
    const reviewCatalogs = config.ai?.review === 'flagged' ? inlineReviewCatalogs(config, groups, inspection.outputs) : undefined
    const acceptedReviews = new Map<string, Map<string, QaCheck[]>>()
    let fatalToolUse = false
    let fatalLocale: string | undefined
    if (await hasProviderReceipt(lockFile)) {
      result.diagnostics.push({ code: 'PROVIDER_COST_UNKNOWN', file: lockFile, severity: needsProvider ? 'error' : 'warning', message: unknownProviderCost })
      if (needsProvider) return { ...result, duration: Date.now() - started }
    }
    let receipt: Promise<void> | undefined
    let uncertainCharge = false
    const recordDispatch = () => receipt ??= createProviderReceipt(lockFile)
    let batchPrepared = false
    /** Locales whose response was fully handled: their batch results were applied */
    const settledLocales = new Set<string>()
    if (batchMode) {
      const requests: TranslateBatchRequest[] = []
      for (const locale of config.targetLocales) {
        const generated = plan.actions.filter(action => action.kind === 'translate' && action.group.locale === locale
          && !authoredBlank(action.group) && !invalidSources.has(pair(action.group))).map(action => action.group)
        if (generated.length === 0) continue
        const request = requestFor(generated, config, config.handWrittenLocales.includes(locale), control, true)
        if (reviewCatalogs !== undefined) addInlineReviewEvidence(request, config, reviewCatalogs,
          group => options.resetLock ? undefined : planningLock.groups[group.id]?.targets[group.locale])
        requests.push(request)
      }
      if (requests.length > 0 || await readBatchState(stateFile) !== undefined) {
        const support = (await ensureAdapter()).batch
        if (support === undefined) throw new BatchStateError('BATCH_UNSUPPORTED', 'Message Batches need ai.provider anthropic', stateFile)
        const estimate = result.estimate?.total
        const followUpUsd = estimate?.paidEquivalentUsd != null && estimate.batch?.paidEquivalentUsd != null
          ? Math.max(0, estimate.paidEquivalentUsd - estimate.batch.paidEquivalentUsd) : undefined
        const batchRequestUsd = estimate?.batch?.paidEquivalentUsd != null && estimate.batch.requests > 0
          ? estimate.batch.paidEquivalentUsd / estimate.batch.requests : undefined
        const prepared = await control.wait(support.prepare({
          requests, stateFile, timeoutMs: batchTimeoutMs(options),
          ...(options.batchAdopt === undefined ? {} : { adopt: options.batchAdopt }),
          ...(maxCostUsd === undefined ? {} : { maxCostUsd }),
          ...(followUpUsd === undefined ? {} : { followUpUsd }),
          ...(batchRequestUsd === undefined ? {} : { batchRequestUsd }),
          signal: control.signal, deadlineAt: control.deadlineAt, shutdownTimeoutMs: control.shutdownTimeoutMs,
        }))
        batchPrepared = true
        const { usage: batchUsage, usageByLocale, ...summary } = prepared
        result.batch = prepared.stopped === undefined ? summary : { ...summary, message: prepared.stopped.message }
        // Paid once for all locales: the sync follow-ups are admitted against the cap minus this
        if (batchUsage !== undefined) result.usage = { perLocale: { ...usageByLocale }, total: batchUsage }
        if (prepared.stopped !== undefined) {
          result.stopped = { reason: prepared.stopped.reason, message: prepared.stopped.message, pending: result.pending }
          return { ...result, duration: Date.now() - started }
        }
      }
    }
    for (const locale of config.targetLocales) {
      if (stop()) break
      const work = plan.actions.filter(action => (action.kind === 'translate' || action.kind === 'raw') && action.group.locale === locale)
      const generated: RuntimeGroup[] = []
      for (const action of work) {
        if (action.kind === 'raw' || authoredBlank(action.group)) {
          attemptedGroups.add(pair(action.group))
          const candidate = renderSourceGroupedMessage(action.group)
          const gate = validateCandidateGroup(action.group, candidate, { producer: 'raw', htmlMessages: config.validation.htmlMessages })
          result.diagnostics.push(...gate.diagnostics)
          if (gate.accepted) values.set(pair(action.group), gate.value)
          else fail(action.group, 'Candidate refused by structural gate')
        } else if (invalidSources.has(pair(action.group))) {
          attemptedGroups.add(pair(action.group))
          fail(action.group, 'Source message is structurally invalid')
        } else generated.push(action.group)
      }
      if (generated.length === 0) continue
      let dispatched = false
      let operation: Promise<Awaited<ReturnType<TranslationAdapter['translateBatch']>>> | undefined
      let usageConsumed = false
      try {
        control.throwIfStopped()
        const localeAdapter = await ensureAdapter()
        if (stop()) break
        const request = requestFor(generated, config, config.handWrittenLocales.includes(locale), control, batchPrepared)
        if (reviewCatalogs !== undefined) addInlineReviewEvidence(request, config, reviewCatalogs,
          group => options.resetLock ? undefined : planningLock.groups[group.id]?.targets[group.locale])
        const previousSpend = priorSpend(result.usage?.total)
        if (maxCostUsd !== undefined && previousSpend === null && result.usage?.total.billing !== 'subscription') {
          result.stopped = { reason: 'budget', message: 'Cannot enforce maxCost: previous usage is unknown', pending: result.pending }
          break
        }
        if (maxCostUsd !== undefined && previousSpend === null) logger.warn('Cannot enforce maxCost: previous usage is unknown; continuing (subscription run)')
        if (maxCostUsd !== undefined) request.budget = { maxCostUsd, spentUsd: previousSpend ?? 0 }
        if (batchPrepared) request.beforeProviderDispatch = recordDispatch
        else await recordDispatch()
        for (const group of generated) attemptedGroups.add(pair(group))
        control.throwIfStopped()
        dispatched = true
        operation = localeAdapter.translateBatch(request)
        const response = await control.wait(operation)
        if (response.unknownProviderCost || (response.errors?.length && response.usage && uncertainProviderCost(undefined, response.usage))) uncertainCharge = true
        if (response.usage) {
          const previous = result.usage?.total
          const localeUsage = result.usage?.perLocale[locale]
          result.usage = { perLocale: { ...result.usage?.perLocale, [locale]: localeUsage === undefined ? response.usage : sumUsage(localeUsage, response.usage) },
            total: previous === undefined ? response.usage : sumUsage(previous, response.usage) }
        }
        usageConsumed = true
        const checked = ResponseSchema.parse(response)
        if (checked.billedCharacters !== undefined) result.billedCharacters = (result.billedCharacters ?? 0) + checked.billedCharacters
        const expected = new Set(request.texts.map(text => text.id))
        if (checked.acceptedEchoIds !== undefined) echoMembers.set(locale, new Set(checked.acceptedEchoIds.filter(id => expected.has(id))))
        else if (checked.acceptedEchoes !== undefined) unidentifiedEchoCounts.set(locale, checked.acceptedEchoes)
        if (checked.reviewFlagged !== undefined) result.reviewFlagged = { ...result.reviewFlagged, [locale]: checked.reviewFlagged }
        if (checked.batchSizeChanges !== undefined) result.batchSizeChanges = { ...result.batchSizeChanges, [locale]: checked.batchSizeChanges }
        if (checked.collapsedForms !== undefined) result.collapsedForms = { ...result.collapsedForms, [locale]: (result.collapsedForms?.[locale] ?? 0) + checked.collapsedForms }
        if (checked.droppedForms !== undefined) result.droppedForms = { ...result.droppedForms, [locale]: (result.droppedForms?.[locale] ?? 0) + checked.droppedForms }
        if (checked.repairedEncoding !== undefined) result.repairedEncoding = { ...result.repairedEncoding, [locale]: (result.repairedEncoding?.[locale] ?? 0) + checked.repairedEncoding }
        result.diagnostics.push(...checked.diagnostics ?? [])
        const seen = new Set<string>()
        const duplicates = new Set<string>()
        let unknown = false
        for (const item of [...checked.translations, ...(checked.errors ?? []), ...(checked.unresolvedMeaning ?? [])]) {
          if (!expected.has(item.id)) unknown = true
          if (seen.has(item.id)) duplicates.add(item.id)
          seen.add(item.id)
        }
        const translations = new Map(checked.translations.filter(item => !duplicates.has(item.id)).map(item => [item.id, item.translatedValue]))
        const errored = new Set((checked.errors ?? []).map(item => item.id))
        if (config.ai?.review === 'flagged' && !request.skipReview) {
          const accepted = new Map<string, QaCheck[]>()
          const seenReviews = new Set<string>()
          for (const item of checked.reviewAccepted ?? []) {
            if (seenReviews.has(item.id)) { accepted.delete(item.id); continue }
            seenReviews.add(item.id)
            if (!expected.has(item.id) || !translations.has(item.id)) continue
            accepted.set(item.id, item.checks.flatMap(check => {
              const known = ReviewCheckSchema.safeParse(check)
              return known.success ? [known.data] : []
            }))
          }
          if (!unknown) acceptedReviews.set(locale, accepted)
        }
        const unresolved = new Map(checked.unresolvedMeaning?.map(item => [item.id, item.reason]))
        let leftPending = false
        for (const group of generated) {
          const meaning = group.members.map(member => unresolved.get(member.id)).find(reason => reason !== undefined)
          if (meaning && !unknown && !group.members.some(member => duplicates.has(member.id))) {
            leftPending = true
            meaningConflicts.set(pair(group), meaning)
            if (!plannedPending.has(pair(group))) result.pending++
            result.diagnostics.push({ code: 'MEANING_UNRESOLVED', severity: 'error', locale, id: group.id, key: group.runtimeKey.map(String).join('.'),
              message: `Review could not preserve the source ${meaning}. Check this translation before writing it.` })
            continue
          }
          // A group with a member that was never sent (also a collected retry after the stop) stays pending; with an errored member it fails, so the error is reported
          if (response.aborted && !unknown && group.members.some(member => !seen.has(member.id)) && !group.members.some(member => errored.has(member.id))) {
            attemptedGroups.delete(pair(group))
            leftPending = true
            continue
          }
          if (unknown || group.members.some(member => !translations.has(member.id))) { fail(group, 'Invalid, duplicate or missing response member ID'); continue }
          const restored = new Map<string, string>()
          for (const member of group.members) {
            const translated = translations.get(member.id)
            if (translated === undefined) continue
            restored.set(member.id, restoreMemberAnswer(group, member, translated))
          }
          const candidate = renderGroupedMessage(group, restored)
          const gate = validateCandidateGroup(group, candidate, generatedValuePolicy(config))
          result.diagnostics.push(...gate.diagnostics)
          if (gate.accepted) values.set(pair(group), gate.value)
          else fail(group, `Refused by the write gate: ${gate.diagnostics.filter(diagnostic => diagnostic.severity === 'error').map(diagnostic => diagnostic.message).join('; ')}`)
        }
        if (response.aborted) {
          const { reason, notReviewed } = response.aborted
          const cause = reason === 'fatal' ? response.aborted.message : `Translation stopped by ${reason}`
          const message = notReviewed === undefined ? cause
            : `${cause} in the flagged review of ${locale}: ${notReviewed} item(s) not reviewed; ${leftPending ? 'unresolved groups remain pending' : `every value of ${locale} was written`}`
          result.stopped = { reason, message, pending: result.pending }
          // Every value of the locale is written: its batch results are used up, and a stopped review does not resume
          if (notReviewed !== undefined && !leftPending && !unknown) settledLocales.add(locale)
          break
        }
        settledLocales.add(locale)
      } catch (error) {
        await captureGroupedCleanup(control, cleanup)
        const usage = usageConsumed ? undefined : getErrorUsage(error) ?? getOperationUsage(operation)
        if (usage) result.usage = { perLocale: { ...result.usage?.perLocale, [locale]: usage }, total: result.usage ? sumUsage(result.usage.total, usage) : usage }
        if (dispatched && receipt && !usageConsumed && !providerSetupDiagnostic(error, locale) && uncertainProviderCost(error, usage)) uncertainCharge = true
        if (isExecutionStopped(error) || stop()) {
          if (isExecutionStopped(error)) {
            if (error.code === 'CANCELLED') result.cancelled = true
            else result.deadlineExceeded = true
          }
          for (const group of generated) attemptedGroups.delete(pair(group))
          break
        }
        if (!dispatched) throw error
        const setup = providerSetupDiagnostic(error, locale)
        if (setup) result.diagnostics.push(setup)
        fatalToolUse = error instanceof Error && error.message.startsWith('AI_AGENT_TOOL_USE')
        for (const group of generated) fail(group, setup?.message ?? (fatalToolUse ? 'AI_AGENT_TOOL_USE' : 'Adapter request failed or returned an invalid response'))
        if (fatalToolUse) {
          fatalLocale = locale
          for (const action of work) values.delete(pair(action.group))
          result.diagnostics.push({ code: 'AI_AGENT_TOOL_USE', locale, severity: 'error', message: 'AI_AGENT_TOOL_USE' })
          break
        }
      }
      if (config.translation.failureMode === 'abort' && result.errors.length) break
    }
    const sourcesBefore = inspection.sources.map(source => ({ file: source.snapshot.file, hash: source.snapshot.hash }))
    let lockSnapshot = snapshotOf(lockFile, inspection.lock.bytes)
    let revision: number | null = originalLock?.revision ?? (inspection.lock.bytes === null ? 0 : null)
    const resetLock = options.resetLock === true
    let replaceUnreadableLock = resetLock && inspection.lock.status !== 'current' && inspection.lock.status !== 'absent'
    const outputsBefore = new Map(inspection.outputs.map(output => [output.file, { file: output.file, hash: output.hash ?? null }]))
    const changed = async (snapshot: TransactionSnapshot) => snapshotOf(snapshot.file, await bytesAt(snapshot.file)).hash !== snapshot.hash
    const changedSources = new Set<string>()
    for (const snapshot of [...sourcesBefore, ...configSnapshots]) if (await changed(snapshot)) {
      changedSources.add(snapshot.file)
      result.diagnostics.push({ code: 'SOURCE_CHANGED', file: snapshot.file, severity: 'error', message: 'Planning input changed during translation' })
    }
    const changedOutputs = new Set<string>()
    for (const snapshot of [...outputsBefore.values(), ...plan.sourceArtifacts.map(artifact => snapshotOf(artifact.file, artifact.originalBytes))]) if (await changed(snapshot)) {
      changedOutputs.add(snapshot.file)
      result.diagnostics.push({ code: 'OUTPUT_CHANGED', file: snapshot.file, severity: 'error', message: 'Output changed during translation' })
    }
    const lockChanged = await changed(lockSnapshot)
    const globalChange = configSnapshots.some(snapshot => changedSources.has(snapshot.file)) || lockChanged
    if (lockChanged) result.diagnostics.push({ code: 'LOCK_CHANGED', file: lockFile, severity: 'error', message: 'Project state changed during translation' })
    const affected = (group: RuntimeGroup) => globalChange || changedOutputs.has(group.outputPath) || group.sourceMembers.some(member => changedSources.has(member.entry.file))
    for (const action of plan.actions) if (affected(action.group)) {
      values.delete(pair(action.group))
      if (action.kind === 'translate' || action.kind === 'raw') fail(action.group, lockChanged ? 'LOCK_CHANGED' : changedOutputs.has(action.group.outputPath) ? 'OUTPUT_CHANGED' : 'SOURCE_CHANGED')
    }
    const beforeArrays = new Set(values.keys())
    withholdIncompleteArrays(plan, values)
    for (const action of plan.actions) if (beforeArrays.has(pair(action.group)) && !values.has(pair(action.group))) fail(action.group, 'ARRAY_WORK_INCOMPLETE')
    const dependencies = (work: readonly RuntimeGroup[]) => {
      const files = new Set(work.flatMap(group => group.sourceMembers.map(member => member.entry.file)))
      return [...configSnapshots, ...sourcesBefore.filter(snapshot => files.has(snapshot.file))]
    }
    const artifactDependencies = new Map<string, TransactionSnapshot[]>()
    for (const artifact of plan.sourceArtifacts) {
      const files = new Set<string>()
      for (const source of inspection.sources) {
        if (await canonicalWriteResource(outputPath(config, config.sourceLocale, source.catalog.namespace)) === artifact.file) files.add(source.snapshot.file)
      }
      artifactDependencies.set(artifact.file, [...configSnapshots, ...sourcesBefore.filter(snapshot => files.has(snapshot.file))])
    }
    let recoveryRequired = false
    for (const locale of config.targetLocales) {
      if (locale === fatalLocale) break
      if (options.locales !== undefined && !options.locales.includes(locale)) continue
      const stopped = stop()
      const actions = plan.actions.filter(action => action.group.locale === locale && !affected(action.group)
        && (!stopped || values.has(pair(action.group))))
      const patches: { id: string; target?: TargetState }[] = []
      const outputs: TransactionOutput[] = []
      const completed: RuntimeGroup[] = []
      const localePrunes = () => plan.prunes.filter(prune => !stopped && !globalChange && !changedOutputs.has(prune.file) && changedSources.size === 0
        && prune.groups.every(group => group.locale === locale) && prune.required.every(group => values.has(pair(group))))
      // One unwritable group (e.g. a blocked path) fails alone; the rest of the locale still commits.
      for (let isolating = true; isolating;) {
        isolating = false
        const written = actions.filter(action => (action.kind === 'translate' || action.kind === 'raw') && values.has(pair(action.group))).map(action => action.group)
        const candidatePrunes = localePrunes()
        for (const file of new Set([...written.map(group => group.outputPath), ...candidatePrunes.map(prune => prune.file)])) {
          const snapshot = outputsBefore.get(file)
          if (!snapshot) continue
          const fileGroups = groups.filter(group => group.outputPath === file && group.locale === locale)
          const failures = await outputWriteFailures({ kind: 'runtime', snapshot, groups: fileGroups,
            values: new Map(written.filter(group => group.outputPath === file).map(group => [group.id, values.get(pair(group)) ?? ''])),
            prunes: candidatePrunes.filter(prune => prune.file === file).map(prune => prune.prune) })
          for (const failure of failures) {
            const group = fileGroups.find(item => item.id === failure.id)
            if (!group) continue
            values.delete(pair(group))
            fail(group, failure.code)
            result.diagnostics.push({ code: failure.code, file, id: group.id, locale, key: group.runtimeKey.map(String).join('.'), severity: 'error',
              message: `Value not written: ${failure.message}` })
            isolating = true
          }
        }
      }
      for (const action of actions) {
        const conflict = meaningConflicts.get(pair(action.group))
        const previous = planningLock.groups[action.group.id]?.targets[locale]
        if (conflict && previous && previous.meaningConflict !== conflict) {
          patches.push({ id: action.group.id, target: { ...previous, meaningConflict: conflict } })
        }
        const candidate = values.get(pair(action.group))
        if ((action.kind === 'translate' || action.kind === 'raw') && candidate !== undefined) {
          let target: TargetState = { inputHash: action.inputHash, valueHash: hash(candidate), origin: 'machine', ...(action.group.countMessage ? { count: true } : {}) }
          if (action.kind === 'translate' && !action.skipReview && config.ai?.review === 'flagged') {
            const current = { inputHash: action.inputHash, valueHash: target.valueHash, policyHash: reviewPolicyHash(resolveGroupReviewPolicy(config, locale)), structurallyValid: true }
            const previous = acceptedGroupChecks(options.resetLock ? undefined : planningLock.groups[action.group.id]?.targets[locale], current)
            const accepted = acceptedReviews.get(locale)
            const checks = action.group.members.every(member => accepted?.has(member.id))
              ? (accepted?.get(action.group.members[0]?.id ?? '') ?? []).filter(check => action.group.members.every(member => accepted?.get(member.id)?.includes(check))) : []
            target = withAcceptedGroupChecks(target, current, [...new Set([...previous, ...checks])])
          }
          patches.push({ id: action.group.id, target })
          completed.push(action.group)
        } else if (action.kind === 'accept' || action.kind === 'record-drift') patches.push({ id: action.group.id, target: action.state })
      }
      const prunes = localePrunes()
      for (const prune of prunes) for (const group of prune.groups) patches.push({ id: group.id })
      const files = new Set([...completed.map(group => group.outputPath), ...prunes.map(prune => prune.file)])
      for (const file of files) {
        const snapshot = outputsBefore.get(file)
        if (!snapshot) throw new Error(`Missing original output snapshot: ${file}`)
        outputs.push({ kind: 'runtime', snapshot, groups: groups.filter(group => group.outputPath === file && group.locale === locale),
          values: new Map(completed.filter(group => group.outputPath === file).map(group => [group.id, values.get(pair(group)) ?? ''])),
          prunes: prunes.filter(prune => prune.file === file).map(prune => prune.prune) })
      }
      // A stopped run keeps a readable lock; an unreadable one cannot take patches, so it is still replaced
      const reset = resetLock && (!stopped || replaceUnreadableLock)
      if (patches.length === 0 && outputs.length === 0 && !reset) continue
      // Acceptance without an output mutation still compares the observed output.
      const acceptanceSnapshots = new Set<TransactionSnapshot>()
      for (const action of actions) {
        if (action.kind !== 'accept' && action.kind !== 'record-drift' && !meaningConflicts.has(pair(action.group))) continue
        const snapshot = outputsBefore.get(action.group.outputPath)
        if (snapshot !== undefined && !files.has(snapshot.file)) acceptanceSnapshots.add(snapshot)
      }
      let durableCommit = false
      let accounted = false
      const accountCommit = () => {
        if (accounted) return
        accounted = true
        result.translated += completed.length
        for (const group of completed) committedGroups.add(pair(group))
        const acceptedMembers = echoMembers.get(locale)
        if (acceptedMembers !== undefined) {
          const ids = completed.filter(group => group.members.some(member => acceptedMembers.has(member.id))).map(group => group.id)
          result.acceptedEchoIds = { ...result.acceptedEchoIds, [locale]: [...new Set(ids)] }
          result.acceptedEchoes = { ...result.acceptedEchoes, [locale]: new Set(ids).size }
        } else {
          const count = unidentifiedEchoCounts.get(locale)
          const generated = actions.filter(action => action.kind === 'translate' && !authoredBlank(action.group))
          const requested = plan.actions.filter(action => action.kind === 'translate' && action.group.locale === locale && !authoredBlank(action.group))
          if (count !== undefined && generated.length === requested.length && generated.every(action => action.group.members.length === 1 && completed.some(group => group.id === action.group.id))) {
            result.acceptedEchoes = { ...result.acceptedEchoes, [locale]: Math.min(count, generated.length) }
          }
        }
        const satisfied = new Set([...completed.map(pair), ...actions.filter(action => action.kind === 'accept').map(action => pair(action.group))])
        result.pending -= plan.pending.filter(group => satisfied.has(pair(group))).length
      }
      try {
        const committed = await commitGroupTransaction({ locale, sources: [...dependencies(actions.map(action => action.group)), ...acceptanceSnapshots,
          ...(prunes.length || reset ? sourcesBefore : [])], outputs,
          project: { snapshot: lockSnapshot, expectedRevision: revision, patches, ...(reset ? { resetLock: true } : {}) }, lease,
          barrier: async (point, journal) => {
            if (point === 'committed') {
              // P2 has persisted the final lock and committed journal at this boundary.
              durableCommit = true
              if (journal.afterRevision !== null) revision = journal.afterRevision
              for (const resource of journal.resources) {
                if (resource.path === lockFile) lockSnapshot = { file: lockFile, hash: resource.afterHash }
                else outputsBefore.set(resource.path, { file: resource.path, hash: resource.afterHash })
              }
            }
            await context.transactionBarrier?.(point, journal)
          } })
        if (committed.revision !== null) revision = committed.revision
        if (replaceUnreadableLock) {
          replaceUnreadableLock = false
          result.diagnostics.push(unreadableLockReplaced(lockFile, config.targetLocales, options.locales ?? config.targetLocales))
        }
        accountCommit()
      } catch (error) {
        const conflict = error instanceof TransactionError && ['SOURCE_CHANGED', 'OUTPUT_CHANGED', 'LOCK_CHANGED'].includes(error.code)
        recoveryRequired = durableCommit || await bytesAt(transactionJournalPath(lockFile)) !== null
        // A failed write fails this locale only; other locales still commit and usage stays reported.
        const code = recoveryRequired ? 'RECOVERY_REQUIRED' : conflict ? error.code : 'WRITE_FAILED'
        if (durableCommit) accountCommit()
        else for (const group of completed) fail(group, code)
        result.diagnostics.push({ code, file: error instanceof TransactionError ? error.file : writeErrorFile(error) ?? lockFile, locale, severity: 'error',
          message: code === 'WRITE_FAILED' ? `Locale ${locale} not written: ${errorMessage(error)}` : code })
        if (recoveryRequired) break
      }
    }
    for (const artifact of plan.sourceArtifacts) {
      if (recoveryRequired || fatalToolUse || stop()) break
      const artifactGroups = sourceGroups.filter(group => group.outputPath === artifact.file)
      const inputs = artifactDependencies.get(artifact.file) ?? []
      if (globalChange || changedOutputs.has(artifact.file) || artifactGroups.some(affected) || inputs.some(input => changedSources.has(input.file))) continue
      let durableCommit = false
      try {
        const committed = await commitGroupTransaction({ locale: null, sources: inputs,
          outputs: [{ kind: 'authoring', snapshot: snapshotOf(artifact.file, artifact.originalBytes), bytes: artifact.desiredBytes }],
          project: { snapshot: lockSnapshot, expectedRevision: revision }, lease,
          barrier: async (point, journal) => {
            if (point === 'committed') {
              durableCommit = true
              if (journal.afterRevision !== null) revision = journal.afterRevision
              const lock = journal.resources.find(resource => resource.path === lockFile)
              if (lock) lockSnapshot = { file: lockFile, hash: lock.afterHash }
            }
            await context.transactionBarrier?.(point, journal)
          } })
        if (committed.revision !== null) revision = committed.revision
        result.sourceFilesWritten += Number(committed.changed)
      } catch (error) {
        if (durableCommit) result.sourceFilesWritten++
        recoveryRequired = durableCommit || await bytesAt(transactionJournalPath(lockFile)) !== null
        if (recoveryRequired) result.diagnostics.push({ code: 'RECOVERY_REQUIRED', file: lockFile, severity: 'error', message: 'Source artifact transaction requires recovery' })
        else if (error instanceof TransactionError && ['SOURCE_CHANGED', 'OUTPUT_CHANGED', 'LOCK_CHANGED'].includes(error.code)) result.diagnostics.push({ code: error.code, file: error.file, severity: 'error', message: error.message })
        else result.diagnostics.push({ code: 'WRITE_FAILED', file: writeErrorFile(error) ?? artifact.file, severity: 'error', message: `Source artifact not written: ${errorMessage(error)}` })
      }
    }
    stop()
    const writeConflict = result.diagnostics.some(diagnostic => ['SOURCE_CHANGED', 'OUTPUT_CHANGED', 'LOCK_CHANGED', 'RECOVERY_REQUIRED'].includes(diagnostic.code))
    // The record goes once the results are written; until then a rerun downloads them again instead of resubmitting
    if (batchPrepared && !uncertainCharge && adapter?.batch !== undefined && !result.cancelled && !result.deadlineExceeded && !recoveryRequired && !writeConflict) {
      await adapter.batch.finish(stateFile, settledLocales)
    }
    result.toTranslate = plan.actions.filter(action => action.kind === 'translate' && !committedGroups.has(pair(action.group))).length
    result.failed = failedGroups.size
    if (receipt) {
      await receipt
      if (uncertainCharge) result.diagnostics.push({ code: 'PROVIDER_COST_UNKNOWN', file: lockFile, severity: 'warning', message: unknownProviderCost })
      else await clearProviderReceipt(lockFile)
    }
    if (result.stopped) result.stopped.pending = result.pending
    return { ...result, duration: Date.now() - started }
  }
  let result: TranslateResult
  try {
    result = await (options.check || options.dry ? execute() : withWriteResources(resources, execute, { signal: control.signal }))
    control.throwIfStopped()
  }
  catch (error) {
    let stopped = isExecutionStopped(error) ? error : undefined
    if (stopped === undefined) {
      try { control.throwIfStopped() } catch (reason) { if (isExecutionStopped(reason)) stopped = reason; else throw reason }
    }
    if (stopped === undefined) throw error
    if (partial === undefined) throw stopped
    result = { ...partial, duration: Date.now() - started, ...(stopped.code === 'CANCELLED' ? { cancelled: true } : { deadlineExceeded: true }) }
  }
  if (options.ci && result.stopped !== undefined) throw new RunStoppedError(result)
  if (options.ci && !options.check && !options.dry && (result.translated > 0 || result.failed > 0)) {
    throw new RunStoppedError(result, `CI mode: ${result.translated} translations needed, ${result.failed} failed`)
  }
  return result
}

export async function groupedWriteResources(context: Pick<GroupedPipelineContext, 'sources' | 'configFiles'>, config: GroupConfig, cwd: string) {
  const sources = await Promise.all(context.sources.map(async source => ({ ...source, file: await canonicalWriteResource(resolve(cwd, source.file)) })))
  const lockFile = await canonicalWriteResource(config.lockFile)
  const configFiles = await Promise.all((context.configFiles ?? []).map(file => canonicalWriteResource(resolve(cwd, file))))
  const namespaces = [...new Set(sources.map(source => source.namespace))]
  const resolveDestinations = (locales: readonly string[]) => Promise.all(namespaces.flatMap(namespace =>
    locales.map(locale => canonicalWriteResource(outputPath(config, locale, namespace)))))
  const [targetDestinations, sourceDestinations] = await Promise.all([
    resolveDestinations(config.targetLocales), resolveDestinations([config.sourceLocale]),
  ])
  const destinations = [...targetDestinations, ...sourceDestinations]
  const resources = [...new Set([lockFile, ...destinations])]
  const forbidden = new Set([lockFile, ...configFiles])
  if (configFiles.includes(lockFile) || [...resources, ...sources.map(source => source.file), ...configFiles].some(isReservedTransactionResource) || sources.some(source => forbidden.has(source.file))
    || destinations.some(file => forbidden.has(file))) throw new Error('Output, source, config and lock resource roles collide')

  const sourcePaths = new Set(sources.map(source => source.file))
  if (targetDestinations.some(file => sourcePaths.has(file))) throw new Error('Output aliases source; resource roles collide')
  return { sources, lockFile, configFiles, resources }
}

const ErrorPathSchema = z.object({ path: z.string() })
function writeErrorFile(error: unknown): string | undefined {
  const parsed = ErrorPathSchema.safeParse(error)
  return parsed.success ? parsed.data.path : undefined
}
/** Groups whose value cannot be merged into the current output file. */
async function outputWriteFailures(output: RuntimeTransactionOutput): Promise<WriteFailure[]> {
  const bytes = await bytesAt(output.snapshot.file)
  // A changed or unreadable file is reported by the commit itself.
  if ((bytes === null ? null : hash(bytes)) !== output.snapshot.hash) return []
  let original: RuntimeValue | undefined
  try { original = bytes === null ? undefined : parseGroupedDocument(Buffer.from(bytes).toString('utf8')) }
  catch { return [] }
  return isolateWriteFailures(original, output)
}

function authoredBlank(group: RuntimeGroup): boolean {
  return group.render.targetForms === 1 && group.members.length === 1 && group.members[0]?.entry.pluralForm === undefined && group.members[0]?.entry.value.trim() === ''
}
function withholdIncompleteArrays(plan: MessageWorkPlan, values: Map<string, string>): void {
  let changed = true
  while (changed) {
    changed = false
    for (const array of plan.arrays) {
      if (array.required.every(group => values.has(pair(group)))) continue
      for (const group of array.required) if (values.delete(pair(group))) changed = true
    }
  }
}
