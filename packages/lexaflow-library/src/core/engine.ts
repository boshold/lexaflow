import { readFileSync, existsSync } from 'node:fs'
import { writeFile, rename, unlink, mkdir } from 'node:fs/promises'
import { basename, dirname, extname } from 'node:path'
import type { LexaflowConfig } from '../types/config.js'
import type {
  TranslateOptions,
  TranslateResult,
} from '../types/engine.js'
import type { TranslationEntry, TranslatedEntry } from '../types/entry.js'
import type { TranslationAdapter } from '../types/adapter.js'
import type { OutputEmitter } from '../types/emitter.js'
import type { TranslationLock } from '../lock/manager.js'
import { parseSourceFile } from '../parsers/detect.js'
import { normalizeSource } from './normalizer.js'
import { resolveContexts } from './context-resolver.js'
import { validate } from './validator.js'
import { diff, detectDrift } from './differ.js'
import { tokenize, detokenize } from './tokenizer.js'
import { merge } from './merger.js'
import { LockManager } from '../lock/manager.js'
import { hash } from '../lock/hasher.js'
import { entryId } from '../utils/composite-key.js'
import { resolveSourceFiles, matchKeys } from '../utils/glob.js'
import { createLogger } from '../utils/logger.js'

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

export interface EngineContext {
  config: LexaflowConfig
  adapter: TranslationAdapter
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
  for (const filePath of sourceFiles) {
    const content = readFileSync(filePath, 'utf-8')
    const namespace = basename(filePath, extname(filePath))
    const parsed = parseSourceFile(filePath, content)
    parsedSources.set(namespace, parsed)
    let entries = normalizeSource(parsed, namespace)
    entries = resolveContexts(entries, parsed, { contextSeparator: config.contextSeparator })
    allEntries.push(...entries)
  }
  return { entries: allEntries, parsedSources }
}

export function readExistingOutput(
  emitter: OutputEmitter,
  outputDir: string,
  locale: string,
  namespace: string,
  sourceEntries: TranslationEntry[] = [],
): Map<string, string> {
  const outputPath = emitter.getOutputPath(outputDir, locale, namespace)
  const map = new Map<string, string>()
  if (!existsSync(outputPath)) return map
  try {
    const content = readFileSync(outputPath, 'utf-8')
    const entries = emitter.parse(content, locale, sourceEntries)
    for (const entry of entries) {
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
  const { config, adapter, emitter, cwd } = ctx
  const errors: Array<{ key: string; locale: string; error: string }> = []
  let translated = 0
  let skipped = 0
  let failed = 0

  // 1-4. Resolve → Parse → Normalize → Resolve contexts
  const { entries: allEntries, parsedSources } = resolveAndParse(config, cwd)
  if (allEntries.length === 0) {
    logger.info('No source keys found')
    return { translated: 0, pending: 0, skipped: 0, failed: 0, errors: [], duration: Date.now() - start }
  }
  logger.info(`Loaded ${allEntries.length} keys from ${parsedSources.size} source file(s)`)

  // 5. Read lock + diff
  const lockManager = new LockManager(config.lockFile)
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
  const diffResult = diff(allEntries, lock, targetLocales, { force: options.force })
  logger.info(`${diffResult.newKeys.length} new, ${diffResult.changedKeys.length} changed, ${diffResult.unchangedKeys.length} unchanged for ${targetLocales.length} locale(s)`)

  // 6. Validate
  const validation = validate(allEntries, config.validation, Object.keys(lock.entries))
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

  // Apply key filter
  let toTranslate = [...diffResult.newKeys, ...diffResult.changedKeys]
  if (options.keys) {
    const matchedKeys = new Set(matchKeys(toTranslate.map((entry) => entry.key), options.keys))
    toTranslate = toTranslate.filter((entry) => matchedKeys.has(entry.key))
  }

  // Dry run: report and return
  if (options.dry) {
    return {
      translated: 0,
      pending: toTranslate.length,
      skipped: allEntries.length - toTranslate.length,
      failed: 0,
      errors: [],
      duration: Date.now() - start,
    }
  }

  // 7-9. Tokenize → Translate → Detokenize → Write per locale
  const emitterInterp = emitter.getInterpolationConfig()
  const namespaces = [...new Set(allEntries.map((entry) => entry.namespace))]

  // Build lookup for toTranslate keys to avoid duplicating with missingPerLocale
  const toTranslateKeySet = new Set(toTranslate.map(entryId))

  for (const locale of targetLocales) {
    // Merge missing-per-locale entries that aren't already in toTranslate
    const missingForLocale = diffResult.missingPerLocale.get(locale) ?? []
    let filteredMissing = missingForLocale.filter(e => !toTranslateKeySet.has(entryId(e)))
    if (options.keys) {
      const matchedKeys = new Set(matchKeys(filteredMissing.map((entry) => entry.key), options.keys))
      filteredMissing = filteredMissing.filter((entry) => matchedKeys.has(entry.key))
    }
    // Detect drifted output files for this locale
    const localeOutputs = new Map<string, string>()
    for (const ns of namespaces) {
      const sourceEntries = allEntries.filter((entry) => entry.namespace === ns)
      const existing = readExistingOutput(emitter, config.outputDir, locale, ns, sourceEntries)
      for (const [key, value] of existing) {
        localeOutputs.set(key, value)
      }
    }
    const driftOutputsByLocale = new Map([[locale, localeOutputs]])
    const driftResult = detectDrift(allEntries, lock, [locale], driftOutputsByLocale)
    const driftedForLocale = (driftResult.get(locale) ?? [])
      .filter(e => !toTranslateKeySet.has(entryId(e)))
    const localeToTranslate = [...toTranslate, ...filteredMissing, ...driftedForLocale]

    // Check if this locale needs any work
    const needsPrune = options.prune && diffResult.orphanedKeys.length > 0
    if (localeToTranslate.length === 0 && !needsPrune) {
      skipped += diffResult.unchangedKeys.length
      continue
    }

    // Translate new/changed keys (skip API call if nothing to translate)
    const localeTranslated: TranslatedEntry[] = []
    if (localeToTranslate.length > 0) {
      // Partition raw entries (bypass adapter) from normal entries
      const rawEntries = localeToTranslate.filter(e => e.isRaw)
      const normalEntries = localeToTranslate.filter(e => !e.isRaw)

      // Raw entries: copy source value directly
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

        // Tokenize + assign a unique per-form id
        const tokenized = normalEntries.map((entry) => {
          const tokenResult = tokenize(entry.value, config.interpolation)
          return { entry, id: entryId(entry), tokenized: tokenResult.tokenized }
        })

        // Ids must be unique within a request, else results cannot be joined back
        assertUniqueEntryIds(normalEntries)
        const sourceById = new Map<string, TranslationEntry>(
          tokenized.map((item) => [item.id, item.entry]),
        )

        // Legacy fallback lookup: key → id, null marks an ambiguous (non-unique) key
        const idByKey = new Map<string, string | null>()
        for (const item of tokenized) {
          idByKey.set(item.entry.key, idByKey.has(item.entry.key) ? null : item.id)
        }

        // Translate
        const batchResult = await adapter.translateBatch({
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
          })),
          sourceLocale: config.sourceLocale,
          targetLocale: locale,
        })

        // Process results — join by id, fall back to a unique legacy key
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
          const detokenized = detokenize(translation.translatedValue, emitterInterp)
          localeTranslated.push({
            ...sourceEntry,
            translatedValue: detokenized,
            targetLocale: locale,
          })
          translated++
        }

        // Collect errors — map the adapter id back to the source key
        if (batchResult.errors) {
          for (const err of batchResult.errors) {
            const sourceEntry = sourceById.get(err.id)
            errors.push({ key: sourceEntry?.key ?? err.id, locale, error: err.error })
            failed++
          }
        }

        const localeFailed = batchResult.errors?.length ?? 0
        logger.info(`${locale}: ${batchResult.translations.length} translated${localeFailed > 0 ? `, ${localeFailed} failed` : ''}`)
      } else if (rawEntries.length > 0) {
        logger.info(`${locale}: ${rawEntries.length} raw (no translation needed)`)
      }
    }

    // Build unchanged entries from existing output files
    // Use all entries not being translated (not just diffResult.unchangedKeys)
    // so that --keys filtering and --force mode preserve non-matching keys
    const localeToTranslateKeySet = new Set(localeToTranslate.map(entryId))
    const notTranslating = allEntries.filter(e => !localeToTranslateKeySet.has(entryId(e)))
    const localeUnchanged: TranslatedEntry[] = []
    for (const ns of namespaces) {
      const sourceEntries = allEntries.filter((entry) => entry.namespace === ns)
      const existing = readExistingOutput(emitter, config.outputDir, locale, ns, sourceEntries)
      for (const entry of notTranslating) {
        if (entry.namespace !== ns) continue
        const existingValue = existing.get(entryId(entry))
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
      orphanedKeys: diffResult.orphanedKeys,
    })

    for (const ns of namespaces) {
      const localeEntries = localeMerged.filter((entry) => entry.namespace === ns)
      if (localeEntries.length === 0) continue

      const output = emitter.emit(localeEntries, locale, ns)
      const outputPath = emitter.getOutputPath(config.outputDir, locale, ns)
      await atomicWrite(outputPath, output)
    }

    // Update lock for this locale
    if (localeTranslated.length > 0) {
      for (const entry of localeTranslated) {
        const id = entryId(entry)
        const lockEntry = lock.entries[id] ?? {
          sourceHash: '',
          translatedAt: new Date().toISOString(),
          targets: {},
        }
        lockEntry.sourceHash = hash(entry.value)
        lockEntry.targets[entry.targetLocale] = hash(entry.translatedValue)
        lockEntry.translatedAt = new Date().toISOString()
        lock.entries[id] = lockEntry
      }
      await lockManager.write(lock)
    }
  }

  // Source locale generation
  for (const ns of namespaces) {
    const nsEntries = allEntries.filter((entry) => entry.namespace === ns)
    const sourceTranslated: TranslatedEntry[] = nsEntries.map((entry) => ({
      ...entry,
      translatedValue: entry.value,
      targetLocale: config.sourceLocale,
    }))
    const output = emitter.emit(sourceTranslated, config.sourceLocale, ns)
    const outputPath = emitter.getOutputPath(config.outputDir, config.sourceLocale, ns)
    await atomicWrite(outputPath, output)
  }

  // Prune orphaned keys from lock
  if (options.prune) {
    for (const orphanedKey of diffResult.orphanedKeys) {
      delete lock.entries[orphanedKey]
    }
    await lockManager.write(lock)
  }

  if (lockManager.hasPendingMigration()) {
    await lockManager.write(lock)
  }

  if (options.ci && (translated > 0 || failed > 0)) {
    throw new Error(`CI mode: ${translated} translations needed, ${failed} failed`)
  }

  return {
    translated,
    pending: 0,
    skipped,
    failed,
    errors,
    duration: Date.now() - start,
  }
}

async function atomicWrite(filePath: string, content: string): Promise<void> {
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
