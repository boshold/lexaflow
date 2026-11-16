import type { AdapterEstimate, AdapterUsage, ReviewRequest, TranslationAdapter } from '../types/adapter.js'
import type { LexaflowConfig } from '../types/config.js'
import type { ReviewLocaleResult, ReviewOptions, ReviewRunResult } from '../types/engine.js'
import type { OutputEmitter } from '../types/emitter.js'
import type { TranslatedEntry, TranslationEntry } from '../types/entry.js'
import type { QaCheck, QaFinding } from '../types/qa.js'
import { LockManager, withReviewed, withTranslations } from '../lock/manager.js'
import type { TranslationLock } from '../lock/manager.js'
import { hash } from '../lock/hasher.js'
import { entryId } from '../utils/composite-key.js'
import { matchKeys } from '../utils/glob.js'
import { createLogger } from '../utils/logger.js'
import { localeLanguage } from './echo.js'
import { atomicWrite, namespacesByOutputPath, pipePluralField, readExistingOutput, resolveAndParse } from './engine.js'
import type { LazyAdapter } from './engine.js'
import { UsageError } from './errors.js'
import { merge } from './merger.js'
import { entriesForLocale, oneFormCountMessages, requiredPluralForms, shouldExpandPlurals } from './plurals.js'
import { checkLocale } from './qa.js'
import { allowsReview } from './hand-written.js'
import { REVIEW_CHECKS, reviewSelectedChecks, selects } from './review-memory.js'
import type { ReviewSelection } from './review-memory.js'
import { acceptedChecks } from '../lock/review-memory.js'
import type { QaValueContext } from './qa.js'
import { newQaFindings } from './qa-baseline.js'
import { detokenize, tokenize, tokenizeWithSourceIds } from './tokenizer.js'
import { sumEstimate, sumUsage } from './usage.js'

const logger = createLogger('engine')

export { REVIEW_CHECKS, reviewSelectedChecks } from './review-memory.js'

/** Findings review cannot repair safely; such values stay for `translate --force --keys` */
const STRUCTURAL_CHECKS: ReadonlySet<QaCheck> = new Set(['placeholders', 'literal', 'pipe-plurals'])

export interface ReviewContext {
  config: LexaflowConfig
  adapter: TranslationAdapter | LazyAdapter
  emitter: OutputEmitter
  cwd: string
}

interface LocaleWork {
  locale: string
  result: ReviewLocaleResult
  request: ReviewRequest
  entriesById: Map<string, TranslationEntry>
  expectedEntries: TranslationEntry[]
  outputs: Map<string, string>
  qaContext: QaValueContext
  /** Checks of the flags sent per id (not accepted before), for the review memory */
  checksById: Map<string, QaCheck[]>
}


export async function runReview(ctx: ReviewContext, options: ReviewOptions = {}): Promise<ReviewRunResult> {
  const start = Date.now()
  const { config, emitter, cwd } = ctx
  const capabilities = ctx.adapter.capabilities
  if (!capabilities?.review) {
    const name = typeof config.adapter === 'string' ? config.adapter : config.adapter.name
    throw new UsageError(`review: the "${name}" adapter cannot review existing translations; set adapter: 'ai'`)
  }
  const unknownLocales = options.locales?.filter(locale => !config.targetLocales.includes(locale)) ?? []
  if (unknownLocales.length > 0) throw new UsageError(`review: not a target locale: ${unknownLocales.join(', ')}`)
  const unknownChecks = options.checks?.filter(check => !REVIEW_CHECKS.some(reviewCheck => reviewCheck === check)) ?? []
  if (unknownChecks.length > 0) {
    throw new UsageError(`review: cannot review ${unknownChecks.join(', ')} findings; checks: ${REVIEW_CHECKS.join(', ')}`)
  }
  const checks: ReadonlySet<QaCheck> = new Set(options.checks ?? REVIEW_CHECKS)
  const selection: ReviewSelection = { named: new Set(options.checks ?? []), ...(options.minSeverity && { minSeverity: options.minSeverity }) }

  let resolved: TranslationAdapter | undefined
  const getAdapter = (): TranslationAdapter => {
    resolved ??= 'resolve' in ctx.adapter ? ctx.adapter.resolve() : ctx.adapter
    return resolved
  }

  const { entries } = resolveAndParse(config, cwd)
  const lockManager = new LockManager(config.lockFile)
  const lock = await lockManager.read()
  const emitterInterp = emitter.getInterpolationConfig()
  const protect = emitterInterp.protectVueI18nSyntax === true
  const escape = emitterInterp.escapeLiteral
  const expandPlurals = shouldExpandPlurals(config, capabilities)
  const namespaces = [...new Set(entries.map(entry => entry.namespace))]

  const cache = new Map<string, { localeEntries: TranslationEntry[]; outputs: Map<string, string> }>()
  const read = (locale: string): { localeEntries: TranslationEntry[]; outputs: Map<string, string> } => {
    const cached = cache.get(locale)
    if (cached) return cached
    const localeEntries = entriesForLocale(entries, locale, expandPlurals)
    const outputs = new Map<string, string>()
    for (const ns of namespaces) {
      const sourceEntries = localeEntries.filter(entry => entry.namespace === ns)
      for (const [id, value] of readExistingOutput(emitter, config.outputDir, locale, ns, sourceEntries)) outputs.set(id, value)
    }
    const value = { localeEntries, outputs }
    cache.set(locale, value)
    return value
  }
  const countIds = oneFormCountMessages(entries, { config, output: emitterInterp, lock, outputs: locale => read(locale).outputs })
  const otherLocales = config.targetLocales.filter(locale => localeLanguage(locale) !== localeLanguage(config.sourceLocale))

  const work: LocaleWork[] = []
  for (const locale of options.locales ?? config.targetLocales) {
    const { localeEntries, outputs } = read(locale)
    const matched = options.keys ? new Set(matchKeys(localeEntries.map(entry => entry.key), options.keys)) : undefined
    const reportIds = matched && new Set(localeEntries.filter(entry => matched.has(entry.key)).map(entry => entryId(entry)))
    const others = otherLocales.filter(other => other !== locale)
    const qaContext: QaValueContext = {
      sourceLocale: config.sourceLocale,
      targetLocale: locale,
      sourceInterpolation: config.interpolation,
      output: emitterInterp,
      pipePlurals: config.output.pipePlurals ?? 'source',
      ...(config.output.countVariables ? { countVariables: config.output.countVariables } : {}),
      ...(config.output.pluralForms ? { pluralForms: config.output.pluralForms } : {}),
      ...(config.output.pluralDecimals ? { pluralDecimals: config.output.pluralDecimals } : {}),
      countMessages: countIds,
      glossary: config.ai?.glossary ?? {},
      qa: config.qa ?? {},
      otherTargets: id => others.flatMap(other => read(other).outputs.get(id) ?? []),
    }
    const { findings: allFindings } = checkLocale(localeEntries, outputs, qaContext, reportIds)
    const findings = options.baseline ? newQaFindings(allFindings, options.baseline) : allFindings
    const structuralIds = new Set(allFindings.filter(finding => STRUCTURAL_CHECKS.has(finding.check)).map(finding => finding.id))
    const flagsById = new Map<string, Array<{ check: QaCheck; flag: string }>>()
    for (const finding of findings) {
      if (!selects(finding, checks, selection)) continue
      flagsById.set(finding.id, [...flagsById.get(finding.id) ?? [], { check: finding.check, flag: `${finding.check}: ${finding.message}` }])
    }
    const checksById = new Map<string, QaCheck[]>()

    const result: ReviewLocaleResult = {
      locale,
      selected: flagsById.size,
      toReview: 0,
      reviewed: 0,
      notSent: 0,
      corrected: 0,
      unchanged: 0,
      dropped: 0,
      failed: 0,
      skipped: { adopted: 0, pending: 0, drifted: 0, structural: 0, reviewed: 0 },
    }
    const entriesById = new Map(localeEntries.map(entry => [entryId(entry), entry]))
    const texts: ReviewRequest['texts'] = []
    if (!allowsReview(config, locale)) {
      result.skipped.handWritten = flagsById.size
      flagsById.clear()
    }
    for (const [id, selectedFlags] of flagsById) {
      const entry = entriesById.get(id)
      const output = outputs.get(id)
      if (entry === undefined || output === undefined) continue
      const lockEntry = lock.entries[id]
      const target = lockEntry?.targets[locale]
      if (lockEntry === undefined || lockEntry.sourceHash !== hash(entry.value) || target === undefined || lockEntry.outdated?.includes(locale)) {
        result.skipped.pending++
        continue
      }
      if (target !== hash(output)) {
        result.skipped.drifted++
        continue
      }
      if (lockEntry.adopted?.includes(locale)) {
        result.skipped.adopted++
        continue
      }
      const accepted = options.recheck ? new Set<string>() : acceptedChecks(lockEntry.reviewed?.[locale], output)
      const open = selectedFlags.filter(flag => !accepted.has(flag.check))
      if (open.length === 0) {
        result.skipped.reviewed++
        continue
      }
      const flags = open.map(flag => flag.flag)
      const source = tokenize(entry.value, config.interpolation, { protectVueI18nSyntax: protect }).tokenized
      const translation = structuralIds.has(id)
        ? undefined
        : tokenizeWithSourceIds(output, emitterInterp, source, {
            protectVueI18nSyntax: protect,
            literalText: raw => escape !== undefined && raw.startsWith('{\'') && raw.endsWith('\'}') && escape(raw.slice(2, -2)) === raw
              ? raw.slice(2, -2)
              : undefined,
          })
      if (translation === undefined) {
        result.skipped.structural++
        continue
      }
      checksById.set(id, open.map(flag => flag.check))
      texts.push({
        id,
        key: entry.key,
        value: source,
        context: entry.context,
        example: entry.example,
        note: entry.note,
        maxLength: entry.maxLength,
        pluralForm: entry.pluralForm,
        contextVariant: entry.contextVariant,
        ...pipePluralField(entry, source, emitterInterp.pipePlurals, {
          mode: config.output.pipePlurals ?? 'source',
          sourceLocale: config.sourceLocale,
          targetLocale: locale,
          ...(config.output.pluralForms ? { overrides: config.output.pluralForms } : {}),
          ...(config.output.pluralDecimals ? { decimals: config.output.pluralDecimals } : {}),
        }, countIds.has(id)),
        translation,
        flags,
      })
    }
    result.toReview = texts.length
    work.push({
      locale,
      result,
      request: {
        texts,
        sourceLocale: config.sourceLocale,
        targetLocale: locale,
        ...(expandPlurals ? { targetPluralForms: requiredPluralForms(locale) } : {}),
      },
      entriesById,
      expectedEntries: localeEntries,
      outputs,
      qaContext,
      checksById,
    })
  }

  const maxCost = options.maxCost ?? config.translation.maxCost
  const hasRequests = work.some(item => item.request.texts.length > 0)
  let estimate: ReviewRunResult['estimate']
  if (hasRequests && (options.dry || maxCost !== undefined)) {
    const adapter = getAdapter()
    if (adapter.estimateReview) {
      const perLocale: Record<string, AdapterEstimate> = {}
      let total: AdapterEstimate | undefined
      for (const item of work) {
        if (item.request.texts.length === 0) continue
        const localeEstimate = await adapter.estimateReview(item.request)
        perLocale[item.locale] = localeEstimate
        total = total ? sumEstimate(total, localeEstimate) : localeEstimate
      }
      if (total) estimate = { perLocale, total }
    }
  }
  const locales = work.map(item => item.result)
  const notReached = (items: LocaleWork[]): void => {
    for (const { result } of items) result.notSent = result.toReview
  }
  const finish = (extra: Partial<ReviewRunResult> = {}): ReviewRunResult => ({
    locales,
    correctedIds: {},
    duration: Date.now() - start,
    ...(estimate && { estimate }),
    ...extra,
  })

  if (maxCost !== undefined && estimate) {
    const total = estimate.total
    if (total.paidEquivalentUsd === null && total.billing !== 'subscription') {
      notReached(work)
      return finish({ stopped: { reason: 'budget', message: `Cannot enforce maxCost: no price data for ${total.model}` } })
    }
    if (total.paidEquivalentUsd !== null && total.paidEquivalentUsd > maxCost) {
      notReached(work)
      return finish({
        stopped: { reason: 'budget', message: `Estimate $${total.paidEquivalentUsd.toFixed(2)} exceeds budget $${maxCost.toFixed(2)}; nothing sent` },
      })
    }
  }
  if (options.dry || !hasRequests) return finish()

  const adapter = getAdapter()
  const review = adapter.review?.bind(adapter)
  if (!review) throw new UsageError(`review: the "${adapter.name}" adapter cannot review existing translations; set adapter: 'ai'`)
  const usagePerLocale: Record<string, AdapterUsage> = {}
  let totalUsage: AdapterUsage | undefined
  const correctedIds: Record<string, string[]> = {}
  let stopped: ReviewRunResult['stopped']

  for (const [index, item] of work.entries()) {
    if (item.request.texts.length === 0) continue
    const { locale, result } = item
    logger.info(`Reviewing ${item.request.texts.length} value(s) → ${locale}`)
    const reviewed = await review({
      ...item.request,
      ...(maxCost !== undefined && { budget: { maxCostUsd: maxCost, spentUsd: totalUsage?.paidEquivalentUsd ?? 0 } }),
    })
    if (reviewed.usage) {
      usagePerLocale[locale] = reviewed.usage
      totalUsage = totalUsage ? sumUsage(totalUsage, reviewed.usage) : reviewed.usage
    }
    result.dropped = reviewed.dropped
    result.failed = reviewed.failed
    result.notSent = Math.min(result.toReview, reviewed.notSent)
    result.reviewed = result.toReview - result.notSent

    const corrected: TranslatedEntry[] = []
    const confirmed = new Set(reviewed.confirmedIds)
    for (const correction of reviewed.corrections) {
      const entry = item.entriesById.get(correction.id)
      if (entry === undefined) continue
      const { variableSpacing } = tokenize(entry.value, config.interpolation, { protectVueI18nSyntax: protect })
      const value = detokenize(correction.translatedValue, emitterInterp, variableSpacing)
      if (value === item.outputs.get(correction.id)) {
        confirmed.add(correction.id)
        continue
      }
      corrected.push({ ...entry, translatedValue: value, targetLocale: locale })
    }
    result.corrected = corrected.length
    result.unchanged = result.reviewed - result.corrected - result.failed

    if (corrected.length > 0) {
      const correctedNamespaces = new Set(corrected.map(entry => entry.namespace))
      const existing: TranslatedEntry[] = item.expectedEntries.flatMap((entry) => {
        const value = item.outputs.get(entryId(entry))
        return value === undefined ? [] : [{ ...entry, translatedValue: value, targetLocale: locale }]
      })
      const merged = merge(corrected, existing, { prune: false })
      for (const [outputPath, group] of namespacesByOutputPath(emitter, config.outputDir, locale, namespaces)) {
        if (!group.some(namespace => correctedNamespaces.has(namespace))) continue
        const groupEntries = merged.filter(entry => group.includes(entry.namespace))
        await atomicWrite(outputPath, emitter.emit(groupEntries, locale, group[0]!))
      }
      for (const entry of corrected) {
        const id = entryId(entry)
        lock.entries[id] = withTranslations(lock.entries[id], hash(entry.value), { [locale]: hash(entry.translatedValue) }, countIds.has(id) ? [locale] : [], config.handWrittenLocales)
      }
      correctedIds[locale] = corrected.map(entry => entryId(entry)).sort()
    }
    rememberReviewed(lock, locale, item, confirmed, corrected, checks, selection)
    if (corrected.length > 0 || confirmed.size > 0) await lockManager.write(lock)
    if (reviewed.aborted) {
      stopped = reviewed.aborted
      notReached(work.slice(index + 1))
      break
    }
  }

  return finish({
    correctedIds,
    ...(totalUsage && { usage: { perLocale: usagePerLocale, total: totalUsage } }),
    ...(stopped && { stopped }),
  })
}

/**
 * Review memory for the values the reviewer confirmed (with the checks it saw) and the corrected values
 * (with the findings of the corrected text). Values not in `confirmed` or `corrected` (dropped, failed,
 * not sent) get none.
 */
function rememberReviewed(
  lock: TranslationLock,
  locale: string,
  item: LocaleWork,
  confirmed: ReadonlySet<string>,
  corrected: readonly TranslatedEntry[],
  checks: ReadonlySet<QaCheck>,
  selection: ReviewSelection,
): void {
  const sent = new Set(item.request.texts.map(text => text.id))
  for (const id of confirmed) {
    const lockEntry = lock.entries[id]
    const output = item.outputs.get(id)
    if (!sent.has(id) || lockEntry === undefined || output === undefined) continue
    lock.entries[id] = withReviewed(lockEntry, locale, output, item.checksById.get(id) ?? [])
  }
  if (corrected.length === 0) return
  const outputs = new Map(item.outputs)
  for (const entry of corrected) outputs.set(entryId(entry), entry.translatedValue)
  const { findings } = checkLocale(item.expectedEntries, outputs, item.qaContext, new Set(corrected.map(entry => entryId(entry))))
  for (const entry of corrected) {
    const id = entryId(entry)
    const lockEntry = lock.entries[id]
    if (lockEntry === undefined) continue
    const selected = reviewSelectedChecks(findings.filter(finding => finding.id === id), checks, selection)
    lock.entries[id] = withReviewed(lockEntry, locale, entry.translatedValue, selected)
  }
}
