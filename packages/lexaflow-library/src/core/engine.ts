import { readFileSync, existsSync } from 'node:fs'
import { writeFile, rename, unlink, mkdir } from 'node:fs/promises'
import { basename, dirname, extname, relative, sep } from 'node:path'
import type { LexaflowConfig } from '../types/config.js'
import type { TranslateOptions, TranslateResult } from '../types/engine.js'
import type { PluralForm, TranslationEntry, TranslatedEntry } from '../types/entry.js'
import type {
  AdapterCapabilities,
  AdapterEstimate,
  AdapterUsage,
  BatchSizeChange,
  TranslateBatchRequest,
  TranslationAdapter,
} from '../types/adapter.js'
import type { OutputEmitter, OutputInterpolationConfig } from '../types/emitter.js'
import type { TranslationLock } from '../lock/manager.js'
import { parseSourceFile } from '../parsers/detect.js'
import { normalizeSource } from './normalizer.js'
import { resolveContexts } from './context-resolver.js'
import { validate } from './validator.js'
import { diff, detectDrift } from './differ.js'
import type { DiffResult } from '../types/diff.js'
import { acceptHandWritten, handWrittenWork, isHandWritten } from './hand-written.js'
import type { HandWrittenWork } from './hand-written.js'
import { keepHandWritten, readHandWrittenFiles } from './hand-written-file.js'
import type { HandWrittenFiles } from './hand-written-file.js'
import { tokenize, detokenize, countPipePluralForms } from './tokenizer.js'
import { merge } from './merger.js'
import { LockManager, withReviewed, withTranslations } from '../lock/manager.js'
import { hash } from '../lock/hasher.js'
import { entryId } from '../utils/composite-key.js'
import { resolveSourceFiles, matchKeys } from '../utils/glob.js'
import { createLogger } from '../utils/logger.js'
import { ConfigError, RunStoppedError } from './errors.js'
import { matchNamespace } from '../utils/path-pattern.js'
import { sumEstimate, sumUsage } from './usage.js'
import { countPendingEntries, entriesForLocale, oneFormCountMessages, outputPipeForms, pipePluralFormsFor, pipePluralTarget, requiredPluralForms, shouldExpandPlurals } from './plurals.js'
import type { PipePluralOptions } from './plurals.js'
import { localeLanguage } from './echo.js'
import { consistencyIndexForLocale, leftoverIndexForLocale, unchangedInOtherLocales } from './qa.js'
import { acceptedChecks } from '../lock/review-memory.js'

const logger = createLogger('engine')

let legacyJoinWarned = false

export function assertUniqueEntryIds(
  entries: Array<Pick<TranslationEntry, 'namespace' | 'key' | 'pluralForm' | 'contextVariant'>>,
): void {
  const seen = new Set<string>()
  for (const entry of entries) {
    const id = entryId(entry)
    if (seen.has(id)) {
      throw new Error(`Duplicate entry id in translation request: "${id}"`)
    }
    seen.add(id)
  }
}

/** Builds the adapter only when a request is needed, so runs with nothing pending need no provider or key. */
export interface LazyAdapter {
  readonly capabilities?: AdapterCapabilities
  resolve(): TranslationAdapter
}

export interface EngineContext {
  config: LexaflowConfig
  adapter: TranslationAdapter | LazyAdapter
  emitter: OutputEmitter
  cwd: string
}

export function resolveAndParse(
  config: LexaflowConfig,
  cwd: string,
): { entries: TranslationEntry[]; parsedSources: Map<string, Record<string, unknown>> } {
  const sourceFiles = resolveSourceFiles(config.sourceFiles, cwd)
  const allEntries: TranslationEntry[] = []
  const parsedSources = new Map<string, Record<string, unknown>>()
  const fileByNamespace = new Map<string, string>()
  for (const filePath of sourceFiles) {
    const content = readFileSync(filePath, 'utf-8')
    const namespace = sourceNamespace(config, cwd, filePath)
    const previous = fileByNamespace.get(namespace)
    if (previous !== undefined) {
      throw new ConfigError(
        `Source files ${previous} and ${filePath} both map to namespace "${namespace}". Use source.path (for example "src/{namespace}/{locale}.json") to name namespaces by folder.`,
      )
    }
    fileByNamespace.set(namespace, filePath)
    const parsed = parseSourceFile(filePath, content)
    parsedSources.set(namespace, parsed)
    let entries = normalizeSource(parsed, namespace)
    entries = resolveContexts(entries, parsed, { contextSeparator: config.contextSeparator })
    allEntries.push(...entries)
  }
  return { entries: allEntries, parsedSources }
}

/** Namespace of a source file: from `source.path` when set, else the file basename. */
export function sourceNamespace(config: LexaflowConfig, cwd: string, filePath: string): string {
  const pattern = config.source?.path
  if (pattern === undefined) return basename(filePath, extname(filePath))
  const relativePath = relative(cwd, filePath).split(sep).join('/')
  const namespace = matchNamespace(pattern, { locale: config.sourceLocale }, relativePath)
  if (namespace === undefined) {
    throw new ConfigError(`Source file ${relativePath} does not match source.path "${pattern}"`)
  }
  return namespace
}

/**
 * Namespaces grouped by the file they are written to for `locale`. Patterns without
 * `{namespace}` (`namespaceMode: 'merge'`) put several namespaces into one file.
 */
export function namespacesByOutputPath(
  emitter: OutputEmitter,
  outputDir: string,
  locale: string,
  namespaces: string[],
): Map<string, string[]> {
  const groups = new Map<string, string[]>()
  for (const namespace of namespaces) {
    const path = emitter.getOutputPath(outputDir, locale, namespace)
    groups.set(path, [...(groups.get(path) ?? []), namespace])
  }
  return groups
}

export function readExistingOutput(
  emitter: OutputEmitter,
  outputDir: string,
  locale: string,
  namespace: string,
  sourceEntries: TranslationEntry[] = [],
): Map<string, string> {
  const outputPath = emitter.getOutputPath(outputDir, locale, namespace)
  if (!existsSync(outputPath)) return new Map()
  return parseOutputContent(emitter, () => readFileSync(outputPath, 'utf-8'), locale, namespace, sourceEntries)
}

/** Output values of one namespace from file content, by entry id; empty when it cannot be read or parsed. */
export function parseOutputContent(
  emitter: OutputEmitter,
  content: () => string,
  locale: string,
  namespace: string,
  sourceEntries: TranslationEntry[] = [],
): Map<string, string> {
  const map = new Map<string, string>()
  try {
    for (const entry of emitter.parse(content(), locale, sourceEntries)) {
      map.set(entryId({ ...entry, namespace, key: entry.baseKey }), entry.value)
    }
  } catch {
    // If parse fails, return empty — will re-translate
  }
  return map
}

export async function runPipeline(
  ctx: EngineContext,
  options: TranslateOptions = {},
): Promise<TranslateResult> {
  const start = Date.now()
  legacyJoinWarned = false
  const { config, emitter, cwd } = ctx
  const adapterSource = ctx.adapter
  let resolvedAdapter: TranslationAdapter | undefined
  function getAdapter(): TranslationAdapter {
    resolvedAdapter ??= 'resolve' in adapterSource ? adapterSource.resolve() : adapterSource
    return resolvedAdapter
  }
  const errors: TranslateResult['errors'] = []
  let translated = 0
  let skipped = 0
  let failed = 0
  let pending = 0
  let stopped: TranslateResult['stopped']
  const usagePerLocale: Record<string, AdapterUsage> = {}
  let totalUsage: AdapterUsage | undefined
  const acceptedEchoes: Record<string, number> = {}
  const acceptedEchoIds: Record<string, string[]> = {}
  const reviewFlagged: Record<string, { flagged: number; total: number }> = {}
  const batchSizeChanges: Record<string, BatchSizeChange[]> = {}

  // 1-4. Resolve → Parse → Normalize → Resolve contexts
  const { entries: allEntries, parsedSources } = resolveAndParse(config, cwd)
  if (allEntries.length === 0) {
    logger.info('No source keys found')
    return { translated: 0, pending: 0, skipped: 0, failed: 0, errors: [], duration: Date.now() - start }
  }
  logger.info(`Loaded ${allEntries.length} keys from ${parsedSources.size} source file(s)`)

  // 5. Read lock + validate
  const lockManager = new LockManager(config.lockFile, { reset: options.resetLock })
  const lock = await lockManager.read()

  const plainEntryIds = new Set(
    allEntries
      .filter((entry) => !entry.pluralForm && !entry.contextVariant)
      .map(entryId),
  )
  for (const entry of allEntries) {
    if (entry.pluralForm || entry.contextVariant) {
      const plainId = entryId({ namespace: entry.namespace, key: entry.key })
      if (!plainEntryIds.has(plainId)) delete lock.entries[plainId]
    }
  }

  const targetLocales = options.locales ?? config.targetLocales
  const expandPlurals = shouldExpandPlurals(config, adapterSource.capabilities)
  const expectedByLocale = new Map(
    targetLocales.map(locale => [locale, entriesForLocale(allEntries, locale, expandPlurals)]),
  )
  const lockExpectedLocales = new Set([...config.targetLocales, ...targetLocales])
  const allExpectedById = new Map<string, TranslationEntry>()
  for (const locale of lockExpectedLocales) {
    for (const entry of entriesForLocale(allEntries, locale, expandPlurals)) allExpectedById.set(entryId(entry), entry)
  }

  const allExpectedEntries = [...allExpectedById.values()]
  const validation = validate(allExpectedEntries, config.validation, Object.keys(lock.entries))
  if (!validation.isValid) {
    logger.error('Validation failed:', validation.errors)
    return {
      translated: 0,
      pending: 0,
      skipped: 0,
      failed: allEntries.length,
      errors: validation.errors.map((validationError) => ({
        key: validationError.key,
        locale: '*',
        error: `[${validationError.rule}] ${validationError.message}`,
      })),
      duration: Date.now() - start,
    }
  }

  const emitterInterp = emitter.getInterpolationConfig()
  const namespaces = [...new Set(allEntries.map((entry) => entry.namespace))]
  const readOutputs = outputReader(
    emitter,
    config.outputDir,
    namespaces,
    locale => expectedByLocale.get(locale) ?? entriesForLocale(allEntries, locale, expandPlurals),
  )
  const withKeys = (entries: TranslationEntry[]): TranslationEntry[] => {
    if (!options.keys) return entries
    const keys = new Set(matchKeys(entries.map((entry) => entry.key), options.keys))
    return entries.filter((entry) => keys.has(entry.key))
  }

  // Hand-written locales first: a baseline that moves a source hash clears the other locales' targets
  const handWritten = new Map<string, HandWrittenWork>()
  /** Hand-written locale files read at the JSON level: values by id, JSON paths by id, leaves no entry writes to */
  const handWrittenFiles = new Map<string, HandWrittenFiles>()
  let baselined = false
  for (const locale of targetLocales.filter(locale => isHandWritten(config, locale))) {
    if (options.force) {
      const line = `${locale}: hand-written locale; --force does not apply, only missing and source-changed values are translated`
      if (options.locales?.includes(locale)) logger.warn(line)
      else logger.info(line)
    }
    const expected = expectedByLocale.get(locale) ?? allEntries
    const files = readHandWrittenFiles(emitter, config.outputDir, locale, expected, readOutputs(locale))
    const outputs = files.values
    handWrittenFiles.set(locale, files)
    if (files.unmapped.length > 0) logger.info(`${locale}: ${files.unmapped.length} value(s) do not match the source's plural forms or shape, kept as written`)
    if (files.extras > 0 && !options.prune) logger.info(`${locale}: ${files.extras} key(s) not in the source, kept; remove them by hand or with --prune`)
    const work = handWrittenWork(expected, lock, locale, outputs)
    const baseline = withKeys(work.baseline)
    if (acceptHandWritten(config, lock, locale, baseline, outputs)) baselined = true
    handWritten.set(locale, { missing: withKeys(work.missing), outdated: withKeys(work.outdated), baseline })
  }

  const diffOptions = { force: options.force, includeAdopted: options.includeAdopted }
  const diffResult = diff(allExpectedEntries, lock, targetLocales, diffOptions)
  logger.info(`${diffResult.newKeys.length} new, ${diffResult.changedKeys.length} changed, ${diffResult.unchangedKeys.length} unchanged for ${targetLocales.length} locale(s)`)

  const countIds = oneFormCountMessages(allEntries, { config, output: emitterInterp, lock, outputs: readOutputs })
  const formsOf = (locale: string): number => pipePluralFormsFor(locale, { overrides: config.output.pluralForms, decimals: config.output.pluralDecimals }).length

  /** Work list of a locale that is not hand-written: new, changed, missing, drifted and count-pending values */
  function regularWork(
    locale: string,
    expectedEntries: TranslationEntry[],
    localeDiff: DiffResult,
    localeOutputs: Map<string, string>,
  ): { entries: TranslationEntry[]; countPending: TranslationEntry[] } {
    let toTranslate = [...localeDiff.newKeys, ...localeDiff.changedKeys]
    let keptAdopted = localeDiff.keptAdopted
    if (options.keys) {
      const matchedKeys = new Set(matchKeys(toTranslate.map((entry) => entry.key), options.keys))
      toTranslate = toTranslate.filter((entry) => matchedKeys.has(entry.key))
      const matchedAdopted = new Set(matchKeys(keptAdopted.map((entry) => entry.key), options.keys))
      keptAdopted = keptAdopted.filter((entry) => matchedAdopted.has(entry.key))
    }
    if (keptAdopted.length > 0) {
      logger.info(`${locale}: kept ${keptAdopted.length} adopted value(s); pass --include-adopted to retranslate them`)
    }
    const toTranslateKeySet = new Set(toTranslate.map(entryId))
    const missingForLocale = localeDiff.missingPerLocale.get(locale) ?? []
    let filteredMissing = missingForLocale.filter(e => !toTranslateKeySet.has(entryId(e)))
    if (options.keys) {
      const matchedKeys = new Set(matchKeys(filteredMissing.map((entry) => entry.key), options.keys))
      filteredMissing = filteredMissing.filter((entry) => matchedKeys.has(entry.key))
    }
    const driftOutputsByLocale = new Map([[locale, localeOutputs]])
    const driftResult = detectDrift(expectedEntries, lock, [locale], driftOutputsByLocale)
    const driftedForLocale = (driftResult.get(locale) ?? [])
      .filter(e => !toTranslateKeySet.has(entryId(e)))
    const queued = new Set([...toTranslate, ...filteredMissing, ...driftedForLocale].map(entryId))
    let countPending = countPendingEntries(expectedEntries, locale, { countIds, lock, outputs: localeOutputs, output: emitterInterp, forms: formsOf(locale) })
      .filter(entry => !queued.has(entryId(entry)))
    if (options.keys) {
      const matchedKeys = new Set(matchKeys(countPending.map((entry) => entry.key), options.keys))
      countPending = countPending.filter((entry) => matchedKeys.has(entry.key))
    }
    return { entries: [...toTranslate, ...filteredMissing, ...driftedForLocale, ...countPending], countPending }
  }

  const localeWork = targetLocales.map((locale) => {
    const expectedEntries = expectedByLocale.get(locale) ?? allEntries
    const handWrittenLocale = handWritten.get(locale)
    const localeDiff = diff(expectedEntries, lock, [locale], handWrittenLocale ? {} : diffOptions)
    const localeOutputs = readOutputs(locale)
    const { entries, countPending } = handWrittenLocale
      ? { entries: [...handWrittenLocale.missing, ...handWrittenLocale.outdated], countPending: [] }
      : regularWork(locale, expectedEntries, localeDiff, localeOutputs)
    const rawEntries = entries.filter(entry => entry.isRaw)
    const normalEntries = entries.filter(entry => !entry.isRaw)
    assertUniqueEntryIds(normalEntries)
    const tokenized = normalEntries.map((entry) => ({
      entry,
      id: entryId(entry),
      tokenized: tokenize(entry.value, config.interpolation, { protectVueI18nSyntax: emitterInterp.protectVueI18nSyntax }).tokenized,
    }))
    const request: TranslateBatchRequest = {
      texts: tokenized.map((item) => ({
        id: item.id,
        key: item.entry.key,
        value: item.tokenized,
        context: item.entry.context,
        example: item.entry.example,
        note: item.entry.note,
        maxLength: item.entry.maxLength,
        pluralForm: item.entry.pluralForm,
        contextVariant: item.entry.contextVariant,
        generated: item.entry.generated,
        ...pipePluralField(item.entry, item.tokenized, emitterInterp.pipePlurals, {
          mode: config.output.pipePlurals ?? 'source',
          sourceLocale: config.sourceLocale,
          targetLocale: locale,
          ...(config.output.pluralForms ? { overrides: config.output.pluralForms } : {}),
          ...(config.output.pluralDecimals ? { decimals: config.output.pluralDecimals } : {}),
        }, countIds.has(item.id)),
      })),
      sourceLocale: config.sourceLocale,
      targetLocale: locale,
      ...(expandPlurals ? { targetPluralForms: requiredPluralForms(locale) } : {}),
      ...(handWrittenLocale
        ? { skipReview: true }
        : config.ai?.review === 'flagged' && { reviewedChecks: reviewMemory(lock, locale, new Map(tokenized.map(item => [item.id, item.entry])), config, emitterInterp) }),
    }
    return {
      locale,
      entries,
      rawEntries,
      normalEntries,
      request,
      localeOutputs,
      expectedEntries,
      localeDiff,
      countPending: countPending.length,
      sourceById: new Map(tokenized.map(item => [item.id, item.entry])),
    }
  })
  const countPending = localeWork.reduce((total, work) => total + work.countPending, 0)
  const handWrittenField = handWritten.size > 0 ? { handWritten: [...handWritten.keys()] } : {}

  if (flaggedLeftoverReview(config, adapterSource)) {
    const sourceLanguage = localeLanguage(config.sourceLocale)
    const leftoverWork = localeWork.filter(work => localeLanguage(work.locale) !== sourceLanguage)
    for (const work of leftoverWork) {
      if (work.request.texts.length === 0 || work.request.skipReview) continue
      const others = leftoverWork.filter(other => other !== work)
      work.request.leftover = {
        index: leftoverIndexForLocale(work.expectedEntries, work.localeOutputs, {
          sourceLocale: config.sourceLocale,
          targetLocale: work.locale,
          sourceInterpolation: config.interpolation,
          output: emitterInterp,
          glossary: config.ai?.glossary ?? {},
          qa: config.qa ?? {},
        }),
        otherTargets: id => others.flatMap(other => other.localeOutputs.get(id) ?? []),
      }
    }
  }

  if (flaggedReview(config, adapterSource)) {
    const sourceLanguage = localeLanguage(config.sourceLocale)
    const qa = config.qa ?? {}
    const otherLocales = config.targetLocales.filter(locale => localeLanguage(locale) !== sourceLanguage)
    for (const work of localeWork) {
      if (work.request.texts.length === 0 || work.request.skipReview) continue
      if (qa.severity?.inconsistent !== 'off' || qa.severity?.unchanged !== 'off') {
        work.request.consistency = consistencyIndexForLocale(work.expectedEntries, work.localeOutputs, {
          sourceInterpolation: config.interpolation,
          output: emitterInterp,
          qa,
        })
      }
      if (qa.severity?.unchanged !== 'off') {
        const others = otherLocales.filter(other => other !== work.locale)
        work.request.unchangedElsewhere = (id) => {
          const entry = work.sourceById.get(id)
          if (entry === undefined) return { unchanged: 0, total: 0 }
          const values = others.flatMap(other => readOutputs(other).get(id) ?? [])
          return unchangedInOtherLocales(entry, values, { sourceInterpolation: config.interpolation, output: emitterInterp })
        }
      }
    }
  }

  for (const work of localeWork) {
    logger.debug(
      `Prepared ${work.locale}: ${work.entries.length} work item(s), ${work.request.texts.length} request item(s), ${work.rawEntries.length} raw`,
    )
  }
  logger.debug(`Prepared ${localeWork.length} locale(s) in ${Date.now() - start}ms`)

  const maxCost = options.maxCost ?? config.translation.maxCost
  const estimatePerLocale: Record<string, AdapterEstimate> = {}
  let totalEstimate: AdapterEstimate | undefined
  const hasRequests = localeWork.some(work => work.request.texts.length > 0)
  const estimator = hasRequests && !options.check && (options.dry || maxCost !== undefined) ? getAdapter() : undefined
  if (estimator?.estimate) {
    for (const work of localeWork) {
      if (work.request.texts.length === 0) continue
      const estimate = await estimator.estimate(work.request)
      estimatePerLocale[work.locale] = estimate
      totalEstimate = totalEstimate ? sumEstimate(totalEstimate, estimate) : estimate
    }
  }
  const estimate = totalEstimate
    ? { perLocale: estimatePerLocale, total: totalEstimate }
    : undefined

  pending = localeWork.reduce((total, work) => total + work.entries.length, 0)
  const drySkipped = options.dry || options.check
    ? localeWork.reduce(
        (total, work) => total + work.expectedEntries.length - work.entries.length,
        0,
      )
    : 0

  if (!options.check && maxCost !== undefined && totalEstimate) {
    if (totalEstimate.paidEquivalentUsd === null && totalEstimate.billing === 'subscription') {
      logger.warn(`Cannot enforce maxCost: no price data for ${totalEstimate.model}; continuing (subscription run)`)
    } else if (totalEstimate.paidEquivalentUsd === null) {
      stopped = {
        reason: 'budget',
        message: `Cannot enforce maxCost: no price data for ${totalEstimate.model}`,
        pending,
      }
    } else if (totalEstimate.paidEquivalentUsd > maxCost) {
      stopped = {
        reason: 'budget',
        message: `Estimate $${totalEstimate.paidEquivalentUsd.toFixed(2)} exceeds budget $${maxCost.toFixed(2)}; nothing sent`,
        pending,
      }
    }
    if (stopped) {
      const result: TranslateResult = {
        translated: 0,
        pending,
        skipped: drySkipped,
        failed: 0,
        errors: [],
        duration: Date.now() - start,
        estimate,
        stopped,
        ...(countPending > 0 ? { countPending } : {}),
        ...handWrittenField,
      }
      if (options.ci) throw new RunStoppedError(result)
      return result
    }
  }

  if (options.dry || options.check) {
    logger.debug(`Dry run completed in ${Date.now() - start}ms`)
    return {
      translated: 0,
      pending,
      skipped: drySkipped,
      failed: 0,
      errors: [],
      duration: Date.now() - start,
      ...(estimate ? { estimate } : {}),
      ...(countPending > 0 ? { countPending } : {}),
      ...handWrittenField,
    }
  }

  pending = 0
  for (const [workIndex, work] of localeWork.entries()) {
    const { locale, entries: localeToTranslate, rawEntries, normalEntries, request } = work

    const files = handWrittenFiles.get(locale)
    const needsPrune = options.prune && (work.localeDiff.orphanedKeys.length > 0 || (files?.extras ?? 0) > 0)
    if (localeToTranslate.length === 0 && !needsPrune) {
      skipped += work.localeDiff.unchangedKeys.length
      continue
    }

    const localeTranslated: TranslatedEntry[] = []
    /** Review memory to write: checks the flagged review accepted, by entry id */
    const reviewAccepted = new Map<string, string[]>()
    let aborted: TranslateResult['stopped'] | undefined
    if (localeToTranslate.length > 0) {
      for (const entry of rawEntries) {
        localeTranslated.push({
          ...entry,
          translatedValue: entry.value,
          targetLocale: locale,
        })
        translated++
      }

      if (normalEntries.length > 0) {
        logger.info(`Translating ${normalEntries.length} keys → ${locale}${rawEntries.length > 0 ? ` (${rawEntries.length} raw)` : ''}`)
        const sourceById = work.sourceById
        const idByKey = new Map<string, string | null>()
        for (const entry of normalEntries) {
          const id = entryId(entry)
          idByKey.set(entry.key, idByKey.has(entry.key) ? null : id)
        }
        const batchResult = await getAdapter().translateBatch({
          ...request,
          ...(maxCost !== undefined
            ? { budget: { maxCostUsd: maxCost, spentUsd: totalUsage?.paidEquivalentUsd ?? 0 } }
            : {}),
        })

        if (batchResult.usage) {
          usagePerLocale[locale] = usagePerLocale[locale]
            ? sumUsage(usagePerLocale[locale], batchResult.usage)
            : batchResult.usage
          totalUsage = totalUsage ? sumUsage(totalUsage, batchResult.usage) : batchResult.usage
        }
        if (batchResult.acceptedEchoes) {
          acceptedEchoes[locale] = (acceptedEchoes[locale] ?? 0) + batchResult.acceptedEchoes
        }
        if (batchResult.acceptedEchoIds && batchResult.acceptedEchoIds.length > 0) {
          acceptedEchoIds[locale] = [...acceptedEchoIds[locale] ?? [], ...batchResult.acceptedEchoIds].sort()
        }
        if (batchResult.reviewFlagged) {
          const previous = reviewFlagged[locale]
          reviewFlagged[locale] = previous
            ? { flagged: previous.flagged + batchResult.reviewFlagged.flagged, total: previous.total + batchResult.reviewFlagged.total }
            : batchResult.reviewFlagged
        }
        if (batchResult.batchSizeChanges && batchResult.batchSizeChanges.length > 0) {
          batchSizeChanges[locale] = [...batchSizeChanges[locale] ?? [], ...batchResult.batchSizeChanges]
        }

        const acceptedById = new Map((batchResult.reviewAccepted ?? []).map(item => [item.id, item.checks]))
        for (const translation of batchResult.translations) {
          let sourceEntry = translation.id ? sourceById.get(translation.id) : undefined
          if (!translation.id && translation.key) {
            const fallbackId = idByKey.get(translation.key)
            if (fallbackId) {
              sourceEntry = sourceById.get(fallbackId)
              if (!legacyJoinWarned) {
                legacyJoinWarned = true
                logger.warn('Adapter returned translations without `id`; joining by `key` is deprecated and will be removed')
              }
            }
          }
          if (!sourceEntry) continue
          const { variableSpacing } = tokenize(sourceEntry.value, config.interpolation, { protectVueI18nSyntax: emitterInterp.protectVueI18nSyntax })
          const detokenized = detokenize(translation.translatedValue, emitterInterp, variableSpacing)
          localeTranslated.push({
            ...sourceEntry,
            translatedValue: detokenized,
            targetLocale: locale,
          })
          const accepted = translation.id ? acceptedById.get(translation.id) : undefined
          if (accepted) reviewAccepted.set(entryId(sourceEntry), accepted)
          translated++
        }

        if (batchResult.errors) {
          for (const err of batchResult.errors) {
            const sourceEntry = sourceById.get(err.id)
            errors.push({
              key: sourceEntry?.key ?? err.id,
              locale,
              error: err.error,
              ...(sourceEntry?.pluralForm ? { pluralForm: sourceEntry.pluralForm } : {}),
              ...(sourceEntry?.contextVariant
                ? { contextVariant: sourceEntry.contextVariant }
                : {}),
            })
            failed++
          }
        }

        const localeFailed = batchResult.errors?.length ?? 0
        logger.info(`${locale}: ${batchResult.translations.length} translated${localeFailed > 0 ? `, ${localeFailed} failed` : ''}`)
        if (batchResult.aborted) {
          const localePending = Math.max(
            0,
            localeToTranslate.length - localeTranslated.length - localeFailed,
          )
          const skippedLocalesPending = localeWork
            .slice(workIndex + 1)
            .reduce((total, skippedWork) => total + skippedWork.entries.length, 0)
          pending = localePending + skippedLocalesPending
          aborted = {
            ...batchResult.aborted,
            pending,
          }
        }
      } else if (rawEntries.length > 0) {
        logger.info(`${locale}: ${rawEntries.length} raw (no translation needed)`)
      }
    }

    // Entries without a new translation (failed, or not reached before a stop) keep their output
    const localeToTranslateKeySet = new Set(localeTranslated.map(entryId))
    const notTranslating = work.expectedEntries.filter(e => !localeToTranslateKeySet.has(entryId(e)))
    const localeUnchanged: TranslatedEntry[] = []
    for (const ns of namespaces) {
      for (const entry of notTranslating) {
        if (entry.namespace !== ns) continue
        const existingValue = work.localeOutputs.get(entryId(entry))
        if (existingValue !== undefined) {
          localeUnchanged.push({
            ...entry,
            translatedValue: existingValue,
            targetLocale: locale,
          })
          skipped++
        }
      }
    }

    // Merge + Write for this locale
    const localeMerged = merge(localeTranslated, localeUnchanged, {
      prune: options.prune ?? false,
      orphanedKeys: work.localeDiff.orphanedKeys,
    })

    for (const [outputPath, group] of namespacesByOutputPath(emitter, config.outputDir, locale, namespaces)) {
      const localeEntries = localeMerged.filter((entry) => group.includes(entry.namespace))
      if (localeEntries.length === 0 && !files) continue
      const emitted = emitter.emit(localeEntries, locale, group[0]!)
      await atomicWrite(outputPath, files
        ? keepHandWritten(outputPath, emitted, localeTranslated.filter(entry => group.includes(entry.namespace)), {
            paths: files.paths,
            expected: work.expectedEntries.filter(entry => group.includes(entry.namespace)),
            prune: options.prune ?? false,
            indent: config.output.indent ?? 2,
            sortKeys: config.output.sortKeys ?? true,
          })
        : emitted)
    }

    // Update lock for this locale
    if (localeTranslated.length > 0) {
      for (const entry of localeTranslated) {
        const id = entryId(entry)
        lock.entries[id] = withTranslations(lock.entries[id], hash(entry.value), {
          [entry.targetLocale]: hash(entry.translatedValue),
        }, countIds.has(id) ? [locale] : [], config.handWrittenLocales)
        const accepted = reviewAccepted.get(id)
        if (accepted) lock.entries[id] = withReviewed(lock.entries[id]!, locale, entry.translatedValue, accepted)
      }
      markFullCountForms(lock, locale, notTranslating, work.localeOutputs, { countIds, output: emitterInterp, forms: formsOf(locale) })
      await lockManager.write(lock)
    }
    if (aborted) {
      stopped = aborted
      break
    }
  }

  // Source locale generation
  for (const [outputPath, group] of namespacesByOutputPath(emitter, config.outputDir, config.sourceLocale, namespaces)) {
    const sourceTranslated: TranslatedEntry[] = allEntries
      .filter((entry) => group.includes(entry.namespace))
      .map((entry) => ({
        ...entry,
        translatedValue: entry.value,
        targetLocale: config.sourceLocale,
      }))
    await atomicWrite(outputPath, emitter.emit(sourceTranslated, config.sourceLocale, group[0]!))
  }

  // Prune orphaned keys from lock
  if (options.prune) {
    for (const orphanedKey of diffResult.orphanedKeys) {
      delete lock.entries[orphanedKey]
    }
    await lockManager.write(lock)
  }

  if (lockManager.hasPendingMigration() || baselined) {
    await lockManager.write(lock)
  }

  const result: TranslateResult = {
    translated,
    pending,
    skipped,
    failed,
    errors,
    duration: Date.now() - start,
    ...(totalUsage ? { usage: { perLocale: usagePerLocale, total: totalUsage } } : {}),
    ...(Object.keys(acceptedEchoes).length > 0 ? { acceptedEchoes } : {}),
    ...(Object.keys(acceptedEchoIds).length > 0 ? { acceptedEchoIds } : {}),
    ...(Object.keys(reviewFlagged).length > 0 ? { reviewFlagged } : {}),
    ...(Object.keys(batchSizeChanges).length > 0 ? { batchSizeChanges } : {}),
    ...(stopped ? { stopped } : {}),
    ...handWrittenField,
  }

  logger.debug(`Pipeline completed in ${result.duration}ms`)

  if (options.ci && stopped) {
    throw new RunStoppedError(result)
  }
  if (options.ci && (translated > 0 || failed > 0)) {
    throw new Error(`CI mode: ${translated} translations needed, ${failed} failed`)
  }
  return result
}

/** `review: 'flagged'`: the checks the reviewer accepted for a fresh translation (tokenized) of the current source. */
function reviewMemory(
  lock: TranslationLock,
  locale: string,
  sourceById: ReadonlyMap<string, TranslationEntry>,
  config: LexaflowConfig,
  output: OutputInterpolationConfig,
): NonNullable<TranslateBatchRequest['reviewedChecks']> {
  return (id, translation) => {
    const entry = sourceById.get(id)
    const lockEntry = lock.entries[id]
    const stored = lockEntry?.reviewed?.[locale]
    if (entry === undefined || stored === undefined || lockEntry?.sourceHash !== hash(entry.value)) return new Set()
    const { variableSpacing } = tokenize(entry.value, config.interpolation, { protectVueI18nSyntax: output.protectVueI18nSyntax })
    return acceptedChecks(stored, detokenize(translation, output, variableSpacing))
  }
}

/** Marks count messages whose unchanged value in `locale` already has the locale's plural forms. */
function markFullCountForms(
  lock: TranslationLock,
  locale: string,
  entries: readonly TranslationEntry[],
  outputs: ReadonlyMap<string, string>,
  scope: { countIds: ReadonlySet<string>; output: OutputInterpolationConfig; forms: number },
): void {
  if (scope.forms < 2) return
  for (const entry of entries) {
    const id = entryId(entry)
    const lockEntry = lock.entries[id]
    const value = outputs.get(id)
    if (!scope.countIds.has(id) || lockEntry === undefined || value === undefined) continue
    if (lockEntry.sourceHash !== hash(entry.value) || lockEntry.targets[locale] !== hash(value)) continue
    if (lockEntry.outdated?.includes(locale) || lockEntry.count?.includes(locale) || outputPipeForms(value, scope.output) !== scope.forms) continue
    lock.entries[id] = withTranslations(lockEntry, lockEntry.sourceHash, {}, [locale])
  }
}

/** `review: 'flagged'` on the AI adapter */
function flaggedReview(config: LexaflowConfig, adapter: TranslationAdapter | LazyAdapter): boolean {
  const isAi = config.adapter === 'ai' || ('name' in adapter && adapter.name === 'ai')
  return isAi && config.ai?.review === 'flagged'
}

/** `review: 'flagged'` with the `leftover` check on: the review pass needs a `leftover` index */
function flaggedLeftoverReview(config: LexaflowConfig, adapter: TranslationAdapter | LazyAdapter): boolean {
  return flaggedReview(config, adapter) && config.qa?.severity?.leftover !== 'off'
}

export function pipePluralField(
  entry: TranslationEntry,
  tokenized: string,
  enabled: boolean | undefined,
  options: PipePluralOptions,
  /** Count message with a one-form source (`oneFormCountMessages`) */
  countMessage = false,
): { pipePluralForms?: number; pipePluralCategories?: PluralForm[]; countMessage?: boolean } {
  if (!enabled || entry.pluralForm !== undefined) return {}
  const target = pipePluralTarget(countPipePluralForms(tokenized), options, countMessage)
  return {
    pipePluralForms: target.forms,
    ...(target.categories ? { pipePluralCategories: target.categories } : {}),
    ...(countMessage && { countMessage: true }),
  }
}

/** Existing outputs per locale, read once; `entries` gives the expected entries of a locale. */
export function outputReader(
  emitter: OutputEmitter,
  outputDir: string,
  namespaces: readonly string[],
  entries: (locale: string) => TranslationEntry[],
): (locale: string) => Map<string, string> {
  const cache = new Map<string, Map<string, string>>()
  return (locale) => {
    const cached = cache.get(locale)
    if (cached) return cached
    const localeEntries = entries(locale)
    const outputs = new Map<string, string>()
    for (const ns of namespaces) {
      const sourceEntries = localeEntries.filter(entry => entry.namespace === ns)
      for (const [id, value] of readExistingOutput(emitter, outputDir, locale, ns, sourceEntries)) outputs.set(id, value)
    }
    cache.set(locale, outputs)
    return outputs
  }
}

export async function atomicWrite(filePath: string, content: string): Promise<void> {
  const dir = dirname(filePath)
  await mkdir(dir, { recursive: true })

  const tmpPath = `${filePath}.tmp`
  try {
    await writeFile(tmpPath, content, 'utf-8')
    await rename(tmpPath, filePath)
  } catch (error) {
    try {
      await unlink(tmpPath)
    } catch {
      // tmp may not exist
    }
    throw error
  }
}
