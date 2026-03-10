import { readFileSync } from 'node:fs'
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
import type { TranslationLog } from '../log/manager.js'
import { parseSourceFile } from '../parsers/detect.js'
import { normalizeSource } from './normalizer.js'
import { resolveContexts } from './context-resolver.js'
import { validate } from './validator.js'
import { diff } from './differ.js'
import { tokenize, detokenize } from './tokenizer.js'
import { merge } from './merger.js'
import { LogManager } from '../log/manager.js'
import { hash } from '../log/hasher.js'
import { compositeKey } from '../utils/composite-key.js'
import { resolveSourceFiles, matchKeys } from '../utils/glob.js'
import { createLogger } from '../utils/logger.js'

const logger = createLogger('engine')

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

export async function runPipeline(
  ctx: EngineContext,
  options: TranslateOptions = {},
): Promise<TranslateResult> {
  const start = Date.now()
  const { config, adapter, emitter, cwd } = ctx
  const errors: Array<{ key: string; locale: string; error: string }> = []
  let translated = 0
  let skipped = 0
  let failed = 0

  // 1-4. Resolve → Parse → Normalize → Resolve contexts
  const { entries: allEntries, parsedSources } = resolveAndParse(config, cwd)
  if (allEntries.length === 0) {
    return { translated: 0, pending: 0, skipped: 0, failed: 0, errors: [], duration: Date.now() - start }
  }

  // 5. Read log + diff (moved before validation so logKeys are available)
  const logManager = new LogManager(config.logFile)
  const log = await logManager.read()

  const targetLocales = options.locales ?? config.targetLocales
  const diffResult = diff(allEntries, log, targetLocales, { force: options.force })

  // 6. Validate (with log keys for orphaned key detection)
  const validation = validate(allEntries, config.validation, Object.keys(log.entries))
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

  // 7-9. Tokenize → Translate → Detokenize per locale
  const emitterInterp = emitter.getInterpolationConfig()
  const allTranslated: TranslatedEntry[] = []

  // Build lookup for toTranslate keys to avoid duplicating with missingPerLocale
  const toTranslateKeySet = new Set(toTranslate.map(e => compositeKey(e.namespace, e.key)))

  for (const locale of targetLocales) {
    // Merge missing-per-locale entries that aren't already in toTranslate
    const missingForLocale = diffResult.missingPerLocale.get(locale) ?? []
    let filteredMissing = missingForLocale.filter(e => !toTranslateKeySet.has(compositeKey(e.namespace, e.key)))
    if (options.keys) {
      const matchedKeys = new Set(matchKeys(filteredMissing.map((entry) => entry.key), options.keys))
      filteredMissing = filteredMissing.filter((entry) => matchedKeys.has(entry.key))
    }
    const localeToTranslate = [...toTranslate, ...filteredMissing]
    if (localeToTranslate.length === 0) continue

    // Tokenize
    const tokenized = localeToTranslate.map((entry) => {
      const tokenResult = tokenize(entry.value, config.interpolation)
      return { entry, tokenized: tokenResult.tokenized }
    })

    // Translate
    const batchResult = await adapter.translateBatch({
      texts: tokenized.map((item) => ({
        key: item.entry.key,
        value: item.tokenized,
        context: item.entry.context,
        example: item.entry.example,
      })),
      sourceLocale: config.sourceLocale,
      targetLocale: locale,
    })

    // Process results
    const sourceByKey = new Map(localeToTranslate.map(entry => [entry.key, entry]))
    for (const translation of batchResult.translations) {
      const sourceEntry = sourceByKey.get(translation.key)!
      const detokenized = detokenize(translation.translatedValue, emitterInterp)
      allTranslated.push({
        ...sourceEntry,
        translatedValue: detokenized,
        targetLocale: locale,
      })
      translated++
    }

    // Collect errors
    if (batchResult.errors) {
      for (const err of batchResult.errors) {
        errors.push({ key: err.key, locale, error: err.error })
        failed++
      }
    }
  }

  // Build unchanged entries for each locale from log
  const unchangedTranslated: TranslatedEntry[] = []
  for (const locale of targetLocales) {
    for (const entry of diffResult.unchangedKeys) {
      const logEntry = log.entries[compositeKey(entry.namespace, entry.key)]
      const target = logEntry?.targets[locale]
      if (target) {
        unchangedTranslated.push({
          ...entry,
          translatedValue: target.value,
          targetLocale: locale,
        })
        skipped++
      }
    }
  }

  // 10. Merge
  const merged = merge(allTranslated, unchangedTranslated, {
    prune: options.prune ?? false,
    orphanedKeys: diffResult.orphanedKeys,
  })

  // 11-12. Emit + Write per locale per namespace
  const namespaces = [...new Set(allEntries.map((entry) => entry.namespace))]

  for (const locale of targetLocales) {
    for (const ns of namespaces) {
      const localeEntries = merged.filter(
        (entry) => entry.targetLocale === locale && entry.namespace === ns,
      )
      if (localeEntries.length === 0) continue

      const output = emitter.emit(localeEntries, locale, ns)
      const outputPath = emitter.getOutputPath(config.outputDir, locale, ns)

      await atomicWrite(outputPath, output)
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

  // 13. Update log
  for (const entry of allTranslated) {
    const ck = compositeKey(entry.namespace, entry.key)
    const logEntry = log.entries[ck] ?? {
      sourceHash: '',
      translatedAt: new Date().toISOString(),
      targets: {},
    }
    logEntry.sourceHash = hash(entry.value)
    logEntry.targets[entry.targetLocale] = {
      hash: hash(entry.translatedValue),
      value: entry.translatedValue,
    }
    logEntry.translatedAt = new Date().toISOString()
    log.entries[ck] = logEntry
  }

  // Prune orphaned keys from log
  if (options.prune) {
    for (const orphanedKey of diffResult.orphanedKeys) {
      delete log.entries[orphanedKey]
    }
  }

  await logManager.write(log)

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
