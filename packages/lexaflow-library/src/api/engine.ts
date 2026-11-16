import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import type { LexaflowConfig } from '../types/config.js'
import type { TranslationAdapter } from '../types/adapter.js'
import type { LexaflowEngine, TranslateOptions, TranslateResult, StatusOptions, StatusResult, AdoptOptions, AdoptResult, MergeLocksOptions, MergeLocksResult, ReviewOptions, ReviewRunResult } from '../types/engine.js'
import type { ValidationResult } from '../types/validation.js'
import { runPipeline, resolveAndParse } from '../core/engine.js'
import type { LazyAdapter } from '../core/engine.js'
import { suggestGlossary } from '../core/glossary.js'
import { checkLocale, checkUnmapped } from '../core/qa.js'
import { runReview } from '../core/review.js'
import type { TranslationEntry } from '../types/entry.js'
import type { QaCheck, QaFinding, QaOptions, QaResult } from '../types/qa.js'
import { REVIEW_CHECKS } from '../core/review-memory.js'
import { acceptedChecks } from '../lock/review-memory.js'
import type { TranslationLock } from '../lock/manager.js'
import { localeLanguage } from '../core/echo.js'
import { entryId } from '../utils/composite-key.js'
import { matchKeys } from '../utils/glob.js'
import type { SuggestGlossaryOptions, SuggestGlossaryResult } from '../core/glossary.js'
import { validate } from '../core/validator.js'
import { diff, detectDrift } from '../core/differ.js'
import { adoptLock } from '../core/adopt.js'
import { handWrittenWork, isHandWritten } from '../core/hand-written.js'
import { readHandWrittenFiles } from '../core/hand-written-file.js'
import type { HandWrittenFiles } from '../core/hand-written-file.js'
import { entriesForLocale, oneFormCountMessages, shouldExpandPlurals } from '../core/plurals.js'
import { UsageError } from '../core/errors.js'
import { parseOutputContent, readExistingOutput } from '../core/engine.js'
import { GitRefReader } from '../core/git.js'
import { hash } from '../lock/hasher.js'
import { LockManager, serializeLock } from '../lock/manager.js'
import { mergeLockEntries } from '../lock/merge.js'
import { adapterCapabilities, resolveAdapter } from '../adapters/registry.js'
import { resolveEmitter } from '../emitters/registry.js'
import { createWatcher } from '../watch/watcher.js'
import { createLogger } from '../utils/logger.js'
import { buildDefaultConfig, defaultAdapter } from '../config/defaults.js'
import { resolveConfig } from '../config/resolve.js'

const logger = createLogger('api')

/**
 * Marks warning and info findings of review checks that the reviewer accepted for the current source and
 * value. Errors are never marked.
 */
function markReviewed(
  findings: QaFinding[],
  locale: string,
  lock: TranslationLock,
  current: { sourceHash: (id: string) => string | undefined; output: ReadonlyMap<string, string> },
): void {
  const byId = new Map<string, QaFinding[]>()
  for (const finding of findings) byId.set(finding.id, [...byId.get(finding.id) ?? [], finding])
  for (const [id, valueFindings] of byId) {
    const lockEntry = lock.entries[id]
    const stored = lockEntry?.reviewed?.[locale]
    const target = current.output.get(id)
    if (stored === undefined || target === undefined || lockEntry?.sourceHash !== current.sourceHash(id)) continue
    const accepted = acceptedChecks(stored, target)
    for (const finding of valueFindings) {
      if (finding.severity !== 'error' && REVIEW_CHECK_SET.has(finding.check) && accepted.has(finding.check)) finding.reviewed = true
    }
  }
}

const REVIEW_CHECK_SET: ReadonlySet<QaCheck> = new Set(REVIEW_CHECKS)

function lazyAdapter(config: LexaflowConfig): LazyAdapter {
  return {
    capabilities: adapterCapabilities(config.adapter),
    resolve: () => resolveAdapter(config.adapter, config),
  }
}

function buildConfig(overrides?: Partial<LexaflowConfig>): LexaflowConfig {
  const adapter = defaultAdapter(overrides ?? {})
  return resolveConfig({ ...buildDefaultConfig(), ...overrides, ...(adapter && { adapter }) })
}

export function createEngine(configOverrides?: Partial<LexaflowConfig>): LexaflowEngine {
  const config = buildConfig(configOverrides)
  const cwd = process.cwd()
  let watcher: ReturnType<typeof createWatcher> | undefined

  return {
    async translate(options?: TranslateOptions): Promise<TranslateResult> {
      const emitter = resolveEmitter(config.outputFormat, config.output)
      return runPipeline({ config, adapter: lazyAdapter(config), emitter, cwd }, options)
    },

    async validate(): Promise<ValidationResult> {
      const { entries } = resolveAndParse(config, cwd)
      const lockManager = new LockManager(config.lockFile)
      const lock = await lockManager.read()
      return validate(entries, config.validation, Object.keys(lock.entries))
    },

    async status(options?: StatusOptions): Promise<StatusResult> {
      const { entries } = resolveAndParse(config, cwd)
      const emitter = resolveEmitter(config.outputFormat, config.output)
      const lockManager = new LockManager(config.lockFile)
      const lock = await lockManager.read()
      const totalKeys = entries.length
      const namespaces = [...new Set(entries.map(e => e.namespace))]

      const unknown = options?.locales?.filter(locale => !config.targetLocales.includes(locale)) ?? []
      if (unknown.length > 0) throw new UsageError(`status: not a target locale: ${unknown.join(', ')}`)
      const targetLocales = options?.locales ?? config.targetLocales

      const locales = targetLocales.map((locale) => {
        const diffResult = diff(entries, lock, [locale], {})
        const missingForLocale = diffResult.missingPerLocale.get(locale) ?? []

        // Read output files and detect drift
        const outputsByLocale = new Map<string, Map<string, string>>()
        const localeOutputs = new Map<string, string>()
        for (const ns of namespaces) {
          const sourceEntries = entries.filter((entry) => entry.namespace === ns)
          const existing = readExistingOutput(
            emitter,
            config.outputDir,
            locale,
            ns,
            sourceEntries,
          )
          for (const [key, value] of existing) {
            localeOutputs.set(key, value)
          }
        }
        outputsByLocale.set(locale, localeOutputs)
        if (isHandWritten(config, locale)) {
          const files = readHandWrittenFiles(emitter, config.outputDir, locale, entries, localeOutputs)
          const work = handWrittenWork(entries, lock, locale, files.values)
          const translated = totalKeys - work.missing.length - work.outdated.length
          const coverage = totalKeys > 0 ? Math.round((translated / totalKeys) * 100) : 0
          return { locale, translated, missing: work.missing.length, outdated: work.outdated.length, drifted: 0, coverage, handWritten: true }
        }
        const driftResult = detectDrift(entries, lock, [locale], outputsByLocale)
        const driftedForLocale = driftResult.get(locale) ?? []

        const drifted = driftedForLocale.length
        const translated = diffResult.unchangedKeys.length - missingForLocale.length - drifted
        const missing = diffResult.newKeys.length + missingForLocale.length
        const outdated = diffResult.changedKeys.length
        const coverage = totalKeys > 0 ? Math.round((translated / totalKeys) * 100) : 0

        return { locale, translated, missing, outdated, drifted, coverage }
      })

      return { locales, totalKeys }
    },

    async suggestGlossary(options: SuggestGlossaryOptions): Promise<SuggestGlossaryResult> {
      if (options.locales.length === 0) throw new UsageError('glossary suggest: at least one locale is required (--locales)')
      if (options.locales.includes(config.sourceLocale)) {
        throw new UsageError(`glossary suggest: "${config.sourceLocale}" is the source locale; pass target locales only`)
      }
      const glossary = config.ai?.glossary ?? {}
      if (options.fromGlossary !== undefined && Object.keys(glossary[options.fromGlossary] ?? {}).length === 0) {
        throw new UsageError(`glossary suggest: ai.glossary has no entries for "${options.fromGlossary}"`)
      }
      const { entries } = resolveAndParse(config, cwd)
      const lazy = lazyAdapter(config)
      let adapter: TranslationAdapter | undefined
      const getAdapter = (): TranslationAdapter => adapter ??= lazy.resolve()
      return suggestGlossary({ sourceLocale: config.sourceLocale, entries, glossary, getAdapter }, options)
    },

    async qa(options: QaOptions = {}): Promise<QaResult> {
      const unknown = options.locales?.filter(locale => !config.targetLocales.includes(locale)) ?? []
      if (unknown.length > 0) throw new UsageError(`qa: not a target locale: ${unknown.join(', ')}`)
      const gitRef = options.since === undefined ? undefined : GitRefReader.open(cwd, options.since, 'qa')
      const { entries } = resolveAndParse(config, cwd)
      const emitter = resolveEmitter(config.outputFormat, config.output)
      const expandPlurals = shouldExpandPlurals(config, adapterCapabilities(config.adapter))
      const namespaces = [...new Set(entries.map(entry => entry.namespace))]
      const result: QaResult = { findings: [], checked: {}, missing: {}, errors: 0, warnings: 0, infos: 0, reviewed: 0 }
      const cache = new Map<string, { localeEntries: TranslationEntry[]; outputs: Map<string, string>; unmapped: HandWrittenFiles['unmapped'] }>()
      const read = (locale: string) => {
        const cached = cache.get(locale)
        if (cached) return cached
        const localeEntries = entriesForLocale(entries, locale, expandPlurals)
        const outputs = new Map<string, string>()
        for (const ns of namespaces) {
          const sourceEntries = localeEntries.filter(entry => entry.namespace === ns)
          for (const [id, value] of readExistingOutput(emitter, config.outputDir, locale, ns, sourceEntries)) outputs.set(id, value)
        }
        const unmapped = isHandWritten(config, locale) ? readHandWrittenFiles(emitter, config.outputDir, locale, localeEntries, outputs).unmapped : []
        const value = { localeEntries, outputs, unmapped }
        cache.set(locale, value)
        return value
      }
      const lock = await new LockManager(config.lockFile).read()
      const output = emitter.getInterpolationConfig()
      const countMessages = oneFormCountMessages(entries, { config, output, lock, outputs: locale => read(locale).outputs })
      // Read lazily: by `leftover` and for unchanged values
      const otherLocales = config.targetLocales.filter(locale => localeLanguage(locale) !== localeLanguage(config.sourceLocale))
      for (const locale of options.locales ?? config.targetLocales) {
        const { localeEntries, outputs, unmapped } = read(locale)
        const matched = options.keys ? new Set(matchKeys(localeEntries.map(entry => entry.key), options.keys)) : undefined
        const reportIds = matched && new Set(localeEntries.filter(entry => matched.has(entry.key)).map(entry => entryId(entry)))
        const others = otherLocales.filter(other => other !== locale)
        const otherTargets = (id: string): string[] => others.flatMap(other => read(other).outputs.get(id) ?? [])
        const checked = checkLocale(localeEntries, outputs, {
          sourceLocale: config.sourceLocale,
          targetLocale: locale,
          sourceInterpolation: config.interpolation,
          output,
          pipePlurals: config.output.pipePlurals ?? 'source',
          ...(config.output.countVariables ? { countVariables: config.output.countVariables } : {}),
          ...(config.output.pluralForms ? { pluralForms: config.output.pluralForms } : {}),
          ...(config.output.pluralDecimals ? { pluralDecimals: config.output.pluralDecimals } : {}),
          countMessages,
          glossary: config.ai?.glossary ?? {},
          qa: config.qa ?? {},
          otherTargets,
        }, reportIds)
        const kept = checkUnmapped(unmapped, { targetLocale: locale, qa: config.qa ?? {} }, reportIds)
        checked.findings.push(...kept.findings)
        checked.checked += kept.checked
        checked.missing -= kept.checked
        const sources = new Map(localeEntries.map(entry => [entryId(entry), entry.value]))
        markReviewed(checked.findings, locale, lock, {
          sourceHash: (id) => {
            const value = sources.get(id)
            return value === undefined ? undefined : hash(value)
          },
          output: outputs,
        })
        result.findings.push(...checked.findings)
        if (gitRef && options.since !== undefined) {
          const previous = new Map<string, string>()
          for (const ns of namespaces) {
            const path = emitter.getOutputPath(config.outputDir, locale, ns)
            const content = gitRef.read(path)
            if (content === undefined) continue
            const sourceEntries = localeEntries.filter(entry => entry.namespace === ns)
            for (const [id, value] of parseOutputContent(emitter, () => content, locale, ns, sourceEntries)) previous.set(id, value)
          }
          result.since = options.since
          result.newFindings = [...result.newFindings ?? [], ...checked.findings.filter(finding => previous.get(finding.id) !== finding.target)]
        }
        result.checked[locale] = checked.checked
        result.missing[locale] = checked.missing
      }
      const open = result.findings.filter(finding => !finding.reviewed)
      result.errors = open.filter(finding => finding.severity === 'error').length
      result.warnings = open.filter(finding => finding.severity === 'warning').length
      result.infos = open.filter(finding => finding.severity === 'info').length
      result.reviewed = result.findings.length - open.length
      return result
    },

    async review(options?: ReviewOptions): Promise<ReviewRunResult> {
      const emitter = resolveEmitter(config.outputFormat, config.output)
      return runReview({ config, adapter: lazyAdapter(config), emitter, cwd }, options)
    },

    async adopt(options: AdoptOptions): Promise<AdoptResult> {
      if (options.locales.length === 0) throw new UsageError('adopt: at least one locale is required (--locales)')
      if (options.locales.includes(config.sourceLocale)) {
        throw new UsageError(`adopt: "${config.sourceLocale}" is the source locale; pass target locales only`)
      }
      const { entries } = resolveAndParse(config, cwd)
      const emitter = resolveEmitter(config.outputFormat, config.output)
      const lockManager = new LockManager(config.lockFile, { reset: options.resetLock })
      const lock = await lockManager.read()
      const expandPlurals = shouldExpandPlurals(config, adapterCapabilities(config.adapter))
      const namespaces = [...new Set(entries.map(e => e.namespace))]

      const entriesByLocale = new Map<string, typeof entries>()
      const outputsByLocale = new Map<string, Map<string, string>>()
      for (const locale of options.locales) {
        const localeEntries = entriesForLocale(entries, locale, expandPlurals)
        const outputs = new Map<string, string>()
        for (const ns of namespaces) {
          const sourceEntries = localeEntries.filter(entry => entry.namespace === ns)
          for (const [id, value] of readExistingOutput(emitter, config.outputDir, locale, ns, sourceEntries)) {
            outputs.set(id, value)
          }
        }
        entriesByLocale.set(locale, localeEntries)
        outputsByLocale.set(locale, isHandWritten(config, locale) ? readHandWrittenFiles(emitter, config.outputDir, locale, localeEntries, outputs).values : outputs)
      }

      const result = adoptLock(entriesByLocale, lock, outputsByLocale, config.handWrittenLocales)
      const write = !options.dry && (result.changed || lockManager.hasPendingMigration())
      if (write) await lockManager.write(lock)
      return { locales: result.locales, cleared: result.cleared, written: write }
    },

    async mergeLocks(options: MergeLocksOptions): Promise<MergeLocksResult> {
      if (options.sources.length === 0) throw new UsageError('lock merge: at least one source lock is required')
      const target = resolve(cwd, config.lockFile)
      const inputs = []
      for (const source of options.sources) {
        const file = resolve(cwd, source.file)
        if (file === target) throw new UsageError(`lock merge: ${source.file} is this config's own lock file`)
        if (!existsSync(file)) throw new UsageError(`lock merge: ${source.file} does not exist`)
        inputs.push({ lock: await new LockManager(file).read(), namespace: source.namespace })
      }
      const lockManager = new LockManager(config.lockFile)
      const lock = await lockManager.read()
      const before = serializeLock(lock)
      const counts = mergeLockEntries(lock, inputs)
      const write = !options.dry && (serializeLock(lock) !== before || lockManager.hasPendingMigration())
      if (write) await lockManager.write(lock)
      return { ...counts, written: write }
    },

    async watch(options?: TranslateOptions): Promise<void> {
      const adapter = resolveAdapter(config.adapter, config)
      const emitter = resolveEmitter(config.outputFormat, config.output)
      watcher = createWatcher({ config, adapter, emitter, cwd, translateOptions: options })
      return watcher.start()
    },

    stopWatch(): void {
      if (watcher) {
        watcher.stop()
        watcher = undefined
      }
    },
  }
}
