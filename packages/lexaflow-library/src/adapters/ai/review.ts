import type { AdmissionResult } from '../../core/checks/admission.js'
import type { EchoOptions } from '../../core/echo.js'
import type { InterpolationConfig } from '../../types/config.js'
import { createLogger } from '../../utils/logger.js'
import type { AiBatchItem } from './batcher.js'
import { conflictingMeaning, meaningConstraint } from './meaning.js'
import { readingPlan, readingDecisions, missingReadings, type MeaningReadings } from './meaning-reading.js'
import type { RequestSpec } from './plan.js'
import { formCategories } from './prompt.js'
import type { ReviewOutput } from './response.js'
import { attemptText, reconcileRows } from './response.js'
import { verifyItem } from './verify.js'
import type { TextChecks } from './verify.js'

const logger = createLogger('ai')

export interface ReviewItem {
  item: AiBatchItem
  translation: string
  /** Why the item was flagged (`review: 'flagged'`) */
  flags?: string[]
}

export interface ReviewBatchContext {
  sourceLocale?: string
  separateDistinctSources?: boolean
  locale: string
  batchIndex: number
  batchCount: number
  interpolation: InterpolationConfig
  protectVueI18nSyntax?: boolean
  /** Echo check for corrections; a correction that repeats the source is dropped */
  echo?: (item: AiBatchItem) => EchoOptions
  /** Strip invisible characters and repair mis-decoded ones in corrections */
  textChecks?: TextChecks
  /** Admission of a correction (shared text checks and write gate); a refused one is dropped */
  admit?: (item: AiBatchItem, text: string) => AdmissionResult
  request(items: ReviewItem[]): Promise<ReviewOutput>
  read?(spec: RequestSpec): Promise<MeaningReadings>
  reviewModel?: string
  flagged?: boolean
  retryUnresolved?: boolean
  isStopError(error: unknown): boolean
}

export interface ReviewBatchResult {
  interrupted?: { error: unknown }
  unresolved?: ReviewOutput['unresolved']
  corrections: Map<string, string>
  warnings: string[]
  /** Corrections that failed verification */
  dropped: number
  /** The review request failed; the batch kept its translations */
  failed: boolean
  /** Items the reviewer left unchanged: no correction and no dropped correction; empty when the request failed */
  confirmed: string[]
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function truncate(value: string, length = 200): string {
  return value.length <= length ? value : `${value.slice(0, length - 1)}…`
}

function partitionBySource(items: ReviewItem[]): ReviewItem[][] {
  const sourcesByTranslation = new Map<string, Map<string, number>>()
  const partitions: ReviewItem[][] = []
  for (const item of items) {
    const sources = sourcesByTranslation.get(item.translation) ?? new Map<string, number>()
    sourcesByTranslation.set(item.translation, sources)
    const partition = sources.get(item.item.value) ?? sources.size
    sources.set(item.item.value, partition)
    const entries = partitions[partition] ??= []
    entries.push(item)
  }
  return partitions
}

export async function reviewBatch(ctx: ReviewBatchContext, items: ReviewItem[]): Promise<ReviewBatchResult> {
  const partitions = ctx.separateDistinctSources ? partitionBySource(items) : [items]
  const results: ReviewBatchResult[] = []
  let interrupted: ReviewBatchResult['interrupted']
  for (const partition of partitions) {
    try {
      results.push(await reviewSingleBatch(ctx, partition))
    } catch (error) {
      if (results.length === 0 || !ctx.isStopError(error)) throw error
      interrupted = { error }
      break
    }
  }

  const corrections = new Map(results.flatMap(result => [...result.corrections]))
  const warnings = results.flatMap(result => result.warnings)
  const unresolved = results.flatMap(result => result.unresolved ?? [])
  if (corrections.size > items.length / 2) {
    const warning = `${ctx.locale}: review changed ${corrections.size} of ${items.length} items`
    logger.warn(warning)
    warnings.push(warning)
  }
  return {
    corrections,
    warnings,
    dropped: results.reduce((total, result) => total + result.dropped, 0),
    failed: results.some(result => result.failed),
    confirmed: results.flatMap(result => result.confirmed),
    ...(unresolved.length > 0 && { unresolved }),
    ...(interrupted && { interrupted }),
  }
}

async function reviewSingleBatch(ctx: ReviewBatchContext, items: ReviewItem[]): Promise<ReviewBatchResult> {
  const corrections = new Map<string, string>()
  const warnings: string[] = []
  let dropped = 0
  if (items.length === 0) return { corrections, warnings, dropped, failed: false, confirmed: [] }

  let response: Awaited<ReturnType<ReviewBatchContext['request']>>
  try {
    response = await ctx.request(items)
  } catch (error) {
    if (ctx.isStopError(error)) throw error
    const warning = `${ctx.locale}: review skipped for batch ${ctx.batchIndex}/${ctx.batchCount} (${message(error)})`
    logger.warn(warning)
    warnings.push(warning)
    const unresolved = ctx.sourceLocale ? items.flatMap(({ item, translation }) => {
      const reason = meaningConstraint(item.value, translation)
      return reason ? [{ id: item.id, reason }] : []
    }) : []
    return { corrections, warnings, dropped, failed: true, confirmed: [], ...(unresolved.length && { unresolved }) }
  }

  const known = new Map(items.map(item => [item.item.id, item]))
  const checks = reconcileRows([...known.keys()], response.checks ?? []).accepted
  const explicitConfirmations = new Set(response.confirmedIds)
  // Some providers repeat a confirmed value verbatim as a no-op correction.
  const proposals = !ctx.sourceLocale ? response.corrections : response.corrections.filter(row => !(explicitConfirmations.has(row.id)
    && !row.forms?.length && known.get(row.id)?.translation === row.text))
  const decisions = [
    ...proposals.map(correction => ({ ...correction, kind: 'correction' as const })),
    ...(response.unresolved ?? []).map(item => ({ ...item, kind: 'unresolved' as const })),
    ...response.confirmedIds.map(id => ({ id, kind: 'confirmed' as const })),
  ]
  const explicit = new Set(decisions.map(row => row.id))
  // A checked pair has its own verdict. An absent correction leaves opposing answers unresolved.
  for (const [id, check] of checks) {
    if (!explicit.has(id) && check.example.trim()) {
      decisions.push(check.sourceTrue === check.translationTrue ? { id, kind: 'confirmed' } : { id, kind: 'unresolved', reason: check.reason })
    }
  }
  const rows = reconcileRows([...known.keys()], decisions)
  dropped += rows.missing.length + rows.refused.size
  if (rows.unknown.length || rows.refused.size || rows.missing.length) {
    const warning = `${ctx.locale}: review response has unknown, duplicate or missing IDs`
    logger.warn(warning)
    warnings.push(warning)
  }
  const unresolved: NonNullable<ReviewOutput['unresolved']> = []
  const confirmed: string[] = []
  for (const decision of decisions) {
    if (decision.kind === 'unresolved' && known.has(decision.id)) unresolved.push({ id: decision.id, reason: decision.reason })
  }
  for (const id of [...rows.missing, ...rows.refused.keys()]) {
    const original = known.get(id)
    if (!original || !ctx.sourceLocale) continue
    const reason = meaningConstraint(original.item.value, original.translation)
    if (reason) unresolved.push({ id, reason })
  }
  for (const row of rows.accepted.values()) {
    const original = known.get(row.id)
    if (!original || row.kind === 'unresolved') continue
    const constraint = ctx.sourceLocale && meaningConstraint(original.item.value, original.translation)
    const check = checks.get(row.id)
    if (ctx.sourceLocale && constraint && (!check || !check.example.trim() || check.reason !== constraint)) {
      unresolved.push({ id: row.id, reason: constraint })
      continue
    }
    if (row.kind === 'confirmed') {
      const conflict = ctx.sourceLocale && conflictingMeaning(original.item.value, original.translation, ctx.sourceLocale, ctx.locale)
      if (check && check.sourceTrue !== check.translationTrue) {
        unresolved.push({ id: row.id, reason: check.reason })
      } else if (conflict) {
        unresolved.push({ id: row.id, reason: conflict })
      } else confirmed.push(row.id)
      continue
    }
    const correction = row
    const categories = formCategories(original.item)
    const verified = verifyItem({
      source: original.item.value,
      translation: correction.text,
      ...(categories !== undefined && { formCategories: categories, forms: correction.forms ?? [] }),
      maxLength: original.item.maxLength,
      pipePluralForms: original.item.pipePluralForms,
      pipePluralCategories: original.item.pipePluralCategories,
      countMessage: original.item.countMessage,
      acceptOneForm: true,
      protectVueI18nSyntax: ctx.protectVueI18nSyntax,
      interpolation: ctx.interpolation,
      ...(ctx.echo && { echo: ctx.echo(original.item) }),
      ...(ctx.textChecks && { textChecks: ctx.textChecks }),
      ...(ctx.admit && { admit: (text: string) => ctx.admit?.(original.item, text) ?? { ok: true } }),
      pluralProfile: original.item.pluralProfile,
      pluralFormIndex: original.item.pluralFormIndex,
      countVariables: original.item.countVariables,
    })
    if (!verified.ok) {
      const problem = verified.failures.map(failure => failure.reason).join('; ')
      logger.debug(`${ctx.locale}: dropped review correction for ${correction.id} (${truncate(correction.reason)}; ${problem}): ${truncate(attemptText(correction))}`)
      if (check && check.sourceTrue !== check.translationTrue) unresolved.push({ id: row.id, reason: check.reason })
      dropped++
      continue
    }
    if (check && check.sourceTrue !== check.translationTrue && verified.text.trim() === original.translation.trim()) {
      unresolved.push({ id: row.id, reason: check.reason })
      continue
    }
    const conflict = ctx.sourceLocale && conflictingMeaning(original.item.value, verified.text, ctx.sourceLocale, ctx.locale)
    if (conflict) {
      unresolved.push({ id: row.id, reason: conflict })
      continue
    }
    corrections.set(correction.id, verified.text)
  }

  if (ctx.read && ctx.sourceLocale && ctx.reviewModel) {
    const independentOnly = new Set<string>()
    const eligible = items.filter(({ item, translation }) => {
      if (!rows.accepted.has(item.id)) return false
      const constraint = meaningConstraint(item.value, translation)
      const check = checks.get(item.id)
      if (constraint === 'negation' && !check && rows.accepted.get(item.id)?.kind === 'confirmed'
        && !(response.checks ?? []).some(row => row.id === item.id)) {
        independentOnly.add(item.id)
        return true
      }
      return !constraint || (check?.reason === constraint && Boolean(check.example.trim()))
    })
    const plan = readingPlan(eligible.map(row => ({ ...row, proposal: corrections.get(row.item.id) })), ctx.sourceLocale, ctx.locale, ctx.reviewModel, ctx.flagged === true)
    if (plan) {
      let readings: MeaningReadings = { readings: [] }
      try {
        readings = await ctx.read(plan.spec)
        const missing = missingReadings(plan.spec, readings)
        if (missing) {
          const retry = await ctx.read(missing.spec)
          readings.readings.push(...retry.readings.filter(reading => missing.ids.has(reading.id)))
        }
      } catch (error) {
        if (ctx.isStopError(error)) throw error
        warnings.push(`${ctx.locale}: independent meaning check failed (${message(error)})`)
      }
      for (const decision of readingDecisions(plan, readings)) {
        const { id, facet } = decision
        if (independentOnly.has(id) && !decision.explicitStatus) continue
        const prior = unresolved.findIndex(row => row.id === id)
        if (prior >= 0 && unresolved[prior]?.reason !== facet) continue
        if (decision.proposalMatches) continue
        const hadProposal = corrections.delete(id)
        const wasConfirmed = confirmed.indexOf(id)
        if (decision.originalMatches && (hadProposal || wasConfirmed >= 0 || prior >= 0)) {
          if (prior >= 0) unresolved.splice(prior, 1)
          if (wasConfirmed < 0) confirmed.push(id)
        } else {
          if (wasConfirmed >= 0) confirmed.splice(wasConfirmed, 1)
          if (prior < 0) unresolved.push({ id, reason: facet })
        }
      }
    }
  }

  if (ctx.retryUnresolved && ctx.sourceLocale && unresolved.length) {
    const sourceLocale = ctx.sourceLocale
    const repair = items.flatMap(row => {
      const reason = unresolved.find(record => record.id === row.item.id)?.reason
      if (!reason) return []
      const contradiction = conflictingMeaning(row.item.value, row.translation, sourceLocale, ctx.locale)
      const check = checks.get(row.item.id)
      const ambiguousDecision = rows.refused.has(row.item.id) || rows.missing.includes(row.item.id)
        || (rows.accepted.get(row.item.id)?.kind !== 'unresolved' && (check?.reason !== reason || !check.example.trim()))
      if (!contradiction && !ambiguousDecision) return []
      const flag = contradiction
        ? `The supplied translation contradicts the source ${reason}. Translate the source again and return a correction that preserves the exact boundary or action.`
        : `A previous response gave inconsistent decisions. Evaluate the supplied text on its own and give exactly one decision for this id, with a ${reason} check.`
      return [{ ...row, flags: [...row.flags ?? [], flag] }]
    })
    if (repair.length) {
      const result = await reviewBatch({ ...ctx, retryUnresolved: false }, repair)
      warnings.push(...result.warnings)
      for (const [id, text] of result.corrections) corrections.set(id, text)
      confirmed.push(...result.confirmed)
      for (const id of [...result.corrections.keys(), ...result.confirmed]) {
        const index = unresolved.findIndex(row => row.id === id)
        if (index >= 0) unresolved.splice(index, 1)
      }
    }
  }

  return { corrections, warnings, dropped, failed: false, confirmed, ...(unresolved.length && { unresolved }) }
}
