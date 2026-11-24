import { validateTargetLocales } from './locale-list.js'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { z } from 'zod'
import { createLogger } from '../utils/logger.js'
import { canResolveMeaningConflict, resolveGroupReviewPolicy } from '../api/group-engine.js'
import { finalizeGroupedMessage, projectSourceGroupedMessage } from '../emitters/grouped.js'
import { escapeVueI18nLiteral } from '../emitters/utils.js'
import { withWriteResources, type WriteLease } from '../lock/coordinator.js'
import { recoverPendingTransaction } from '../lock/recovery.js'
import { acceptedGroupChecks, reviewPolicyHash, withAcceptedGroupChecks } from '../lock/review-policy.js'
import { commitGroupTransaction, transactionJournalPath, TransactionError, type GroupTransactionPlan, type TransactionSnapshot, type TransactionOutput } from '../lock/transaction.js'
import type { TargetState } from '../lock/v8-schema.js'
import type { AdapterEstimate, ReviewRequest, TranslationAdapter } from '../types/adapter.js'
import type { ReviewLocaleResult } from '../types/engine.js'
import { GroupConfigSchema, type GroupConfig, type GroupDiagnostic, type GroupEngineServices, type ReviewOptions, type ReviewRunResult } from '../types/group-engine.js'
import { UnresolvedMeaningSchema } from '../types/message-gate.js'
import type { QaCheck } from '../types/qa.js'
import { RuntimeGroupSchema, type ObservedRuntimeGroup } from '../types/runtime-group.js'
import { providerSetupDiagnostic, UsageError } from './errors.js'
import { createExecutionControl, isExecutionStopped, type ExecutionControl, type ExecutionControlOptions } from './execution-control.js'
import { captureGroupedCleanup, finishGroupedCleanup, type GroupedCleanupState } from './grouped-cleanup.js'
import { groupedWriteResources } from './grouped-pipeline.js'
import { qaGroupedSnapshot } from './grouped-qa.js'
import { inspectGrouped } from './grouped-status.js'
import { pluralProfileForGroup, validateCandidateGroup } from './message-gate.js'
import { newQaFindings } from './qa-baseline.js'
import { REVIEW_CHECKS, selects } from './review-memory.js'
import { groupInputHash } from './runtime-groups.js'
import { detokenize, tokenize, tokenizeWithSourceIds } from './tokenizer.js'
import { getOperationUsage, getErrorUsage, priorSpend, sumEstimate, sumUsage } from './usage.js'

// Built once: every `.strip()` call compiles a new parser.
const StrippedRuntimeGroupSchema = RuntimeGroupSchema.strip()

const logger = createLogger('review')

export interface GroupedReviewContext {
  config: unknown
  sources: readonly { file: string; namespace: string }[]
  cwd?: string
  configFiles?: readonly string[]
  adapter?: TranslationAdapter
  createAdapter?: (config: GroupConfig, control?: ExecutionControlOptions) => TranslationAdapter | Promise<TranslationAdapter>
  estimateOffline?: (request: ReviewRequest, config: GroupConfig) => Promise<AdapterEstimate>
  transactionBarrier?: GroupTransactionPlan['barrier']
}
export interface GroupedReviewResult extends ReviewRunResult { diagnostics: GroupDiagnostic[] }
interface ReviewItem {
  id: string
  existing: string
  source: ReturnType<typeof tokenize>
}
interface Candidate {
  group: ObservedRuntimeGroup
  target: TargetState
  checks: QaCheck[]
  item: ReviewItem
}
interface LocaleWork {
  request: ReviewRequest
  candidates: Candidate[]
  result: ReviewLocaleResult
}
const fingerprint = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')
async function snapshot(file: string): Promise<TransactionSnapshot> {
  try { return { file, hash: fingerprint(await readFile(file)) } }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return { file, hash: null }
    throw error
  }
}
const ResponseSchema = z.object({
  unresolvedMeaning: z.array(UnresolvedMeaningSchema).optional(),
  corrections: z.array(z.object({ id: z.string(), translatedValue: z.string() })), confirmedIds: z.array(z.string()),
  failed: z.number().int().nonnegative(), dropped: z.number().int().nonnegative(), notSent: z.number().int().nonnegative(),
})
const OptionsSchema = z.object({
  locales: z.array(z.string().min(1)).optional(), keys: z.string().min(1).optional(),
  checks: z.array(z.enum(REVIEW_CHECKS)).optional(), minSeverity: z.enum(['info', 'warning']).optional(),
  dry: z.boolean().optional(), recheck: z.boolean().optional(),
  maxCost: z.number().finite().nonnegative().optional(), deadlineAt: z.number().finite().nonnegative().optional(),
})
export function createGroupedReviewService(context: GroupedReviewContext): GroupEngineServices['review'] {
  return options => reviewGroupedMessages(context, options)
}

/** Standalone flagged review over a single leased source/output/state snapshot. */
export async function reviewGroupedMessages(context: GroupedReviewContext, options: ReviewOptions = {}): Promise<GroupedReviewResult> {
  const control = createExecutionControl(options)
  const cleanup: GroupedCleanupState<GroupedReviewResult> = {}
  let failure: { error: unknown } | undefined
  try {
    const result = await reviewControlledMessages(context, options, control, cleanup)
    cleanup.result = result
    return result
  } catch (error) { failure = { error }; throw error }
  finally {
    try { await finishGroupedCleanup(control, cleanup, failure) }
    finally { control.dispose() }
  }
}

async function reviewControlledMessages(context: GroupedReviewContext, options: ReviewOptions, control: ExecutionControl, cleanup: GroupedCleanupState<GroupedReviewResult>): Promise<GroupedReviewResult> {
  control.throwIfStopped()
  const started = Date.now()
  if (!OptionsSchema.safeParse(options).success) throw new UsageError('review: invalid review options')
  const cwd = resolve(context.cwd ?? process.cwd())
  const parsed = GroupConfigSchema.parse(context.config)
  const config = { ...parsed, lockFile: resolve(cwd, parsed.lockFile), outputDir: resolve(cwd, parsed.outputDir) }
  validateTargetLocales('review', options.locales, config.targetLocales)
  const checks: ReadonlySet<QaCheck> = new Set(options.checks ?? REVIEW_CHECKS)
  const selection = { named: new Set(options.checks ?? []), minSeverity: options.minSeverity }
  const { sources, lockFile, configFiles, resources } = await groupedWriteResources(context, config, cwd)
  let partial: GroupedReviewResult | undefined
  const execute = async (lease?: WriteLease): Promise<GroupedReviewResult> => {
    if (lease) await recoverPendingTransaction({ anchor: lockFile, projectLockPath: lockFile, resources, lease })
    const { snapshot: inspection } = await inspectGrouped({ config, sources, cwd }, 'require-current-lock')
    if (!('value' in inspection.lock)) throw inspection.lock.error
    const lock = inspection.lock.value
    const qa = qaGroupedSnapshot(config, cwd, inspection, { locales: options.locales, keys: options.keys })
    const findings = options.baseline ? newQaFindings(qa.findings, options.baseline) : qa.findings
    const findingsByGroup = new Map<string, typeof findings>()
    for (const finding of findings) {
      const key = JSON.stringify([finding.locale, finding.id])
      const current = findingsByGroup.get(key) ?? []
      current.push(finding)
      findingsByGroup.set(key, current)
    }
    const inputs = [...inspection.sources.map(source => ({ file: source.snapshot.file, hash: source.snapshot.hash })), ...await Promise.all(configFiles.map(snapshot))]
    const originalOutputs = new Map(inspection.outputs.map(output => [output.file, { file: output.file, hash: output.hash ?? null }]))
    let lockSnapshot: TransactionSnapshot = { file: lockFile, hash: inspection.lock.bytes === null ? null : fingerprint(inspection.lock.bytes) }
    let revision = lock.revision
    const result: GroupedReviewResult = { locales: [], correctedIds: {}, duration: 0, diagnostics: [] }
    partial = result
    cleanup.result = result
    const work: LocaleWork[] = []
    for (const locale of new Set(options.locales ?? config.targetLocales)) {
      const handWritten = config.handWrittenLocales.includes(locale)
      const report: ReviewLocaleResult = { locale, selected: 0, toReview: 0, reviewed: 0, notSent: 0, corrected: 0, unchanged: 0, dropped: 0, failed: 0,
        skipped: { ...(handWritten ? { handWritten: 0 } : {}), adopted: 0, pending: 0, drifted: 0, reviewed: 0, structural: 0 } }
      result.locales.push(report)
      const candidates: Candidate[] = []
      const request: ReviewRequest = { texts: [], sourceLocale: config.sourceLocale, targetLocale: locale,
        signal: control.signal, deadlineAt: control.deadlineAt, shutdownTimeoutMs: control.shutdownTimeoutMs }
      const policyHash = reviewPolicyHash(resolveGroupReviewPolicy(config, locale))
      for (const group of inspection.outputs.flatMap(output => output.groups).filter(group => group.locale === locale)) {
        const selected = (findingsByGroup.get(JSON.stringify([locale, group.id])) ?? []).filter(finding => selects(finding, checks, selection))
        if (!selected.length) continue
        report.selected++
        const target = lock.groups[group.id]?.targets[locale]
        if (handWritten) { report.skipped.handWritten = (report.skipped.handWritten ?? 0) + 1; continue }
        if (target?.origin === 'human' || target?.origin === 'baseline') { report.skipped.adopted++; continue }
        const inputHash = groupInputHash(group)
        if (!target || target.inputHash !== inputHash || group.countMessage && !target.count
          || target.meaningConflict && !canResolveMeaningConflict(config, 'review')) { report.skipped.pending++; continue }
        if (target.valueHash !== group.observedHash) { report.skipped.drifted++; continue }
        const accepted = options.recheck || target.meaningConflict ? new Set<string>() : acceptedGroupChecks(target, {
          valueHash: target.valueHash, inputHash, policyHash, structurallyValid: group.valid })
        const open = selected.filter(finding => !accepted.has(finding.check))
        if (!open.length) { report.skipped.reviewed++; continue }
        if (!group.valid || group.observedValue === undefined) { report.skipped.structural++; continue }
        const entry = group.members[0]?.entry
        if (!entry) throw new Error('Runtime group has no source')
        const source = tokenize(projectSourceGroupedMessage(StrippedRuntimeGroupSchema.parse(group)), config.interpolation,
          { protectVueI18nSyntax: group.render.format !== 'i18next' })
        const translation = tokenizeWithSourceIds(group.observedValue, group.render.interpolation, source.tokenized, {
          protectVueI18nSyntax: group.render.format !== 'i18next',
          literalText: raw => raw.startsWith("{'") && raw.endsWith("'}") && escapeVueI18nLiteral(raw.slice(2, -2)) === raw ? raw.slice(2, -2) : undefined,
        })
        if (translation === undefined) { report.skipped.structural++; continue }
        const id = group.id
        const contexts = [...new Set(group.members.flatMap(member => member.entry.context === undefined ? [] : [member.entry.context]))]
        candidates.push({ group, target, checks: [...new Set(open.map(finding => finding.check))], item: { id, source, existing: group.observedValue } })
        request.texts.push({ id, key: entry.key, value: source.tokenized, translation, flags: open.map(finding => `${finding.check}: ${finding.message}`),
          ...(contexts.length ? { context: contexts.join('\n') } : {}), example: entry.example, note: entry.note,
          ...(group.render.targetForms === 1 ? { maxLength: entry.maxLength } : {}), contextVariant: entry.contextVariant,
          ...(group.render.format === 'i18next' ? { pluralForm: entry.pluralForm } : {
            pluralProfile: pluralProfileForGroup(group), countVariables: group.render.countVariables,
            pipePluralForms: group.render.targetForms, ...(group.requiredForms.length ? { pipePluralCategories: group.requiredForms } : {}),
            ...(group.countMessage ? { countMessage: true } : {}),
          }) })
      }
      const forms = [...new Set(candidates.flatMap(candidate => candidate.group.requiredForms))]
      if (forms.length) request.targetPluralForms = forms
      report.toReview = candidates.length
      work.push({ request, candidates, result: report })
    }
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
    const finish = () => { stop(); return { ...result, duration: Date.now() - started } }
    const notReached = (from: number) => { for (const item of work.slice(from)) item.result.notSent = item.result.toReview }
    let adapter: TranslationAdapter | undefined
    const getAdapter = async () => {
      control.throwIfStopped()
      adapter ??= context.adapter ?? await control.wait(Promise.resolve(context.createAdapter?.(config, control)))
      if (!adapter?.review) throw new UsageError('review: eligible work requires an adapter supporting review')
      return adapter
    }
    if (!work.some(item => item.candidates.length)) return finish()
    if (stop()) { notReached(0); return finish() }
    const maxCost = options.maxCost ?? config.translation.maxCost
    if (options.dry || maxCost !== undefined) {
      const estimator = context.estimateOffline ?? (options.dry ? undefined : (await getAdapter()).estimateReview?.bind(adapter))
      if (estimator) for (const item of work) {
        if (!item.candidates.length) continue
        control.throwIfStopped()
        const estimate = await control.wait(estimator(item.request, config))
        result.estimate = { perLocale: { ...result.estimate?.perLocale, [item.result.locale]: estimate }, total: result.estimate ? sumEstimate(result.estimate.total, estimate) : estimate }
      }
      if (maxCost !== undefined && result.estimate) {
        const total = result.estimate.total
        if (total.paidEquivalentUsd === null && total.billing !== 'subscription' || total.paidEquivalentUsd !== null && total.paidEquivalentUsd > maxCost) {
          notReached(0)
          result.stopped = { reason: 'budget', message: total.paidEquivalentUsd === null ? `Cannot enforce maxCost: no price data for ${total.model}` : `Estimate $${total.paidEquivalentUsd.toFixed(2)} exceeds budget $${maxCost.toFixed(2)}; nothing sent` }
        }
      }
    }
    if (options.dry || result.stopped) return finish()
    if (!lease) throw new Error('Mutating review requires a write lease')
    for (const [index, item] of work.entries()) {
      if (stop()) { notReached(index); break }
      if (!item.candidates.length) continue
      const { locale } = item.result
      let response: Awaited<ReturnType<NonNullable<TranslationAdapter['review']>>>
      let dispatched = false
      let operation: Promise<Awaited<ReturnType<NonNullable<TranslationAdapter['review']>>>> | undefined
      try {
        const provider = await getAdapter()
        if (stop()) { notReached(index); break }
        if (!provider.review) throw new Error('Review unavailable')
        const previousSpend = priorSpend(result.usage?.total)
        if (maxCost !== undefined && previousSpend === null && result.usage?.total.billing !== 'subscription') {
          result.stopped = { reason: 'budget', message: 'Cannot enforce maxCost: previous usage is unknown' }
          notReached(index)
          break
        }
        if (maxCost !== undefined && previousSpend === null) logger.warn('Cannot enforce maxCost: previous usage is unknown; continuing (subscription run)')
        dispatched = true
        operation = provider.review({ ...item.request, ...(maxCost === undefined ? {} : { budget: { maxCostUsd: maxCost, spentUsd: previousSpend ?? 0 } }) })
        response = await control.wait(operation)
      } catch (error) {
        await captureGroupedCleanup(control, cleanup)
        const usage = getErrorUsage(error) ?? getOperationUsage(operation)
        if (usage) result.usage = { perLocale: { ...result.usage?.perLocale, [locale]: usage }, total: result.usage ? sumUsage(result.usage.total, usage) : usage }
        if (isExecutionStopped(error) || stop()) {
          if (isExecutionStopped(error)) {
            if (error.code === 'CANCELLED') result.cancelled = true
            else result.deadlineExceeded = true
          }
          if (dispatched) item.result.reviewed = item.result.toReview
          else item.result.notSent = item.result.toReview
          notReached(index + 1)
          break
        }
        if (!dispatched) throw error
        const setup = providerSetupDiagnostic(error, locale)
        if (setup) result.diagnostics.push(setup)
        item.result.reviewed = item.result.toReview
        item.result.failed = item.result.toReview
        continue
      }
      if (response.usage) result.usage = { perLocale: { ...result.usage?.perLocale, [locale]: response.usage }, total: result.usage ? sumUsage(result.usage.total, response.usage) : response.usage }
      const checked = ResponseSchema.safeParse(response)
      if (!checked.success) {
        item.result.reviewed = item.result.toReview; item.result.failed = item.result.toReview
        result.diagnostics.push({ code: 'REVIEW_RESPONSE_INVALID', locale, severity: 'error', message: 'Review response does not satisfy the adapter contract' })
        continue
      }
      const expected = new Set(item.request.texts.map(text => text.id))
      const seen = new Set<string>()
      const duplicates = new Set<string>()
      let unknown = false
      for (const id of [...checked.data.corrections.map(correction => correction.id), ...checked.data.confirmedIds, ...(checked.data.unresolvedMeaning ?? []).map(member => member.id)]) {
        if (!expected.has(id)) unknown = true
        if (seen.has(id)) duplicates.add(id)
        seen.add(id)
      }
      if (unknown || duplicates.size) result.diagnostics.push({ code: 'REVIEW_RESPONSE_INVALID', locale, severity: 'error', message: 'Review response has unknown or duplicate request IDs' })
      const corrections = new Map(checked.data.corrections.filter(correction => !duplicates.has(correction.id)).map(correction => [correction.id, correction.translatedValue]))
      const confirmed = new Set(checked.data.confirmedIds.filter(id => !duplicates.has(id)))
      const changes: Array<{ candidate: Candidate; value: string; target: TargetState; corrected: boolean }> = []
      const conflicts = new Map(checked.data.unresolvedMeaning?.map(member => [member.id, member.reason]))
      let unresolved = 0
      for (const candidate of item.candidates) {
        const { item: member } = candidate
        const reason = conflicts.get(member.id)
        if (!unknown && !duplicates.has(member.id) && reason !== undefined) {
          result.diagnostics.push({ code: 'MEANING_UNRESOLVED', locale, id: candidate.group.id, key: candidate.group.runtimeKey.map(String).join('.'), severity: 'error', message: `Review could not preserve the source ${reason}.` })
          changes.push({ candidate, value: member.existing, corrected: false, target: { ...candidate.target, reviewed: undefined, meaningConflict: reason } })
          unresolved++
          continue
        }
        if (unknown || duplicates.has(member.id) || !corrections.has(member.id) && !confirmed.has(member.id)) { unresolved++; continue }
        const correction = corrections.get(member.id)
        let value = correction === undefined ? member.existing : detokenize(correction, { ...candidate.group.render.interpolation,
          ...(candidate.group.render.format === 'i18next' ? {} : { escapeLiteral: escapeVueI18nLiteral }) }, member.source.variableSpacing)
        if (correction !== undefined) value = finalizeGroupedMessage(candidate.group, value)
        const corrected = value !== member.existing
        const gate = validateCandidateGroup(candidate.group, value, { producer: corrected ? 'review' : 'review-confirmation', htmlMessages: config.validation.htmlMessages, qa: config.qa })
        result.diagnostics.push(...gate.diagnostics)
        if (!gate.accepted) { item.result.dropped++; continue }
        const valueHash = fingerprint(value)
        const target = withAcceptedGroupChecks({ ...candidate.target, meaningConflict: undefined, valueHash, ...(corrected ? { reviewed: undefined } : {}) }, {
          valueHash, inputHash: groupInputHash(candidate.group), policyHash: reviewPolicyHash(resolveGroupReviewPolicy(config, locale)), structurallyValid: true,
        }, candidate.checks)
        changes.push({ candidate, value, target, corrected })
      }
      // Aggregate adapter failures identify no individual IDs; they never authorize acceptance.
      const unaccounted = checked.data.failed + checked.data.dropped + checked.data.notSent
      if (unaccounted > unresolved) {
        result.diagnostics.push({ code: 'REVIEW_RESPONSE_INVALID', severity: 'error', locale, message: 'Review response counters overlap identified results' })
        changes.splice(0)
      }
      item.result.notSent = Math.min(item.result.toReview, checked.data.notSent)
      item.result.failed = Math.min(item.result.toReview - item.result.notSent, checked.data.failed)
      item.result.dropped += Math.min(item.result.toReview - item.result.notSent - item.result.failed, checked.data.dropped)
      if (unresolved > Math.max(unaccounted, conflicts.size) && !unknown && duplicates.size === 0) result.diagnostics.push({ code: 'REVIEW_RESPONSE_INCOMPLETE', locale, severity: 'warning', message: 'Review omitted items without confirmation or correction' })
      item.result.reviewed = item.result.toReview - item.result.notSent
      const changedInputs = new Set<string>()
      for (const before of inputs) if ((await snapshot(before.file)).hash !== before.hash) changedInputs.add(before.file)
      const lockChanged = (await snapshot(lockFile)).hash !== lockSnapshot.hash
      const changedOutputs = new Set<string>()
      for (const before of originalOutputs.values()) if ((await snapshot(before.file)).hash !== before.hash) changedOutputs.add(before.file)
      const globalChange = lockChanged || configFiles.some(file => changedInputs.has(file))
      const eligible = changes.filter(({ candidate }) => !globalChange && !changedOutputs.has(candidate.group.outputPath)
        && !candidate.group.sourceMembers.some(member => changedInputs.has(member.entry.file)))
      const withheld = changes.length - eligible.length
      if (withheld) {
        item.result.dropped += withheld
        result.diagnostics.push({ file: lockChanged ? lockFile : [...changedInputs][0] ?? [...changedOutputs][0], locale, code: lockChanged ? 'LOCK_CHANGED' : changedInputs.size ? 'SOURCE_CHANGED' : 'OUTPUT_CHANGED', severity: 'error', message: 'Review inputs changed; dependent acceptance withheld' })
      }
      if (eligible.length) {
        const files = [...new Set(eligible.filter(value => value.corrected).map(value => value.candidate.group.outputPath))]
        const outputs: TransactionOutput[] = files.map(file => ({ kind: 'runtime', snapshot: originalOutputs.get(file) ?? { file, hash: null },
          groups: inspection.outputs.find(output => output.file === file)?.groups.map(group => StrippedRuntimeGroupSchema.parse(group)) ?? [],
          values: new Map(eligible.filter(value => value.corrected && value.candidate.group.outputPath === file).map(value => [value.candidate.group.id, value.value])) }))
        const dependencies = inputs.filter(input => configFiles.includes(input.file) || eligible.some(value => value.candidate.group.sourceMembers.some(member => member.entry.file === input.file)))
        for (const value of eligible) {
          const before = originalOutputs.get(value.candidate.group.outputPath)
          if (before && !files.includes(before.file) && !dependencies.some(input => input.file === before.file)) dependencies.push(before)
        }
        let durable = false
        const account = () => {
          const corrected = eligible.filter(value => value.corrected)
          item.result.corrected += corrected.length
          item.result.unchanged += eligible.filter(value => !value.corrected && !value.target.meaningConflict).length
          if (corrected.length) result.correctedIds[locale] = corrected.map(value => value.candidate.group.id).sort()
        }
        try {
          const committed = await commitGroupTransaction({ locale, sources: dependencies, outputs,
            project: { snapshot: lockSnapshot, expectedRevision: revision, patches: eligible.map(value => ({ id: value.candidate.group.id, target: value.target })) }, lease,
            barrier: async (point, journal) => {
              if (point === 'committed') {
                durable = true
                revision = journal.afterRevision ?? revision
                for (const resource of journal.resources) {
                  if (resource.path === lockFile) lockSnapshot = { file: lockFile, hash: resource.afterHash }
                  else originalOutputs.set(resource.path, { file: resource.path, hash: resource.afterHash })
                }
              }
              await context.transactionBarrier?.(point, journal)
            } })
          revision = committed.revision ?? revision
          account()
        } catch (error) {
          const recovery = durable || (await snapshot(transactionJournalPath(lockFile))).hash !== null
          if (durable) account()
          else item.result.dropped += eligible.length
          result.diagnostics.push({ file: error instanceof TransactionError ? error.file : lockFile, locale, code: recovery ? 'RECOVERY_REQUIRED' : error instanceof TransactionError ? error.code : 'TRANSACTION_FAILED', severity: 'error', message: 'Review transaction could not finish cleanly' })
          if (recovery || !(error instanceof TransactionError)) { notReached(index + 1); break }
        }
      }
      if (response.aborted) { result.stopped = response.aborted; notReached(index + 1); break }
    }
    return finish()
  }
  try {
    const result = await (options.dry ? execute() : withWriteResources(resources, execute, { signal: control.signal }))
    control.throwIfStopped()
    return result
  }
  catch (error) {
    let stopped = isExecutionStopped(error) ? error : undefined
    if (stopped === undefined) {
      try { control.throwIfStopped() } catch (reason) { if (isExecutionStopped(reason)) stopped = reason; else throw reason }
    }
    if (stopped === undefined) throw error
    if (partial === undefined) throw stopped
    for (const locale of partial.locales) locale.notSent = Math.max(locale.notSent, locale.toReview - locale.reviewed)
    return { ...partial, duration: Date.now() - started, ...(stopped.code === 'CANCELLED' ? { cancelled: true } : { deadlineExceeded: true }) }
  }
}
