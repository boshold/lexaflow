import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, extname, resolve } from 'node:path'
import { createLoadedEngine, loadLexaflowConfigWithSources, createLogger, getAdapterErrorUsage, GLOSSARY_REFERENCE_MODES, parseSourceFile, serializeSourceFile } from '@bosdev/lexaflow-library'
import type { Glossary, LexaflowConfig } from '@bosdev/lexaflow-library'
import { z } from 'zod'
import type { GlobalOptions } from '../../options.js'
import { renderEstimate, renderUsage, reportContext } from '../report.js'
import { isUserError } from '../user-error.js'


const logger = createLogger('cli')

const TermMapSchema = z.record(z.string(), z.string())
const OUTPUT_EXTENSIONS = new Set(['.json', '.json5', '.yaml', '.yml'])

export interface GlossarySuggestCliOptions extends GlobalOptions {
  locales?: string
  out?: string
  fromGlossary?: string
  referenceMode?: string
  wrap?: boolean
  maxTerms?: string
  maxCost?: string
}

interface GlossaryFile {
  glossary: Glossary
  /** The file is a flat `{ "<term>": "<translation>" }` map */
  flat: boolean
}

/** A flat term map belongs to the only requested locale. */
function readGlossaryFile(path: string, locales: readonly string[]): GlossaryFile {
  if (!existsSync(path)) return { glossary: {}, flat: false }
  const content = parseSourceFile(path, readFileSync(path, 'utf-8'))
  const wrapped = z.record(z.string(), TermMapSchema).safeParse(content)
  if (wrapped.success) return { glossary: wrapped.data, flat: false }
  const flat = TermMapSchema.safeParse(content)
  if (flat.success && locales.length === 1) return { glossary: { [locales[0]!]: flat.data }, flat: true }
  if (flat.success) throw new Error(`${path}: a flat { "<term>": "<translation>" } file needs exactly one locale`)
  throw new Error(`${path}: expected { "<term>": "<translation>" } or { "<locale>": { "<term>": "<translation>" } }`)
}

function sortedTerms(entries: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(entries).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
}

function positiveNumber(value: string | undefined, name: string): number | undefined | Error {
  if (value === undefined) return undefined
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : new Error(`Invalid ${name}: expected a positive number`)
}

export async function glossarySuggestHandler(opts: GlossarySuggestCliOptions): Promise<number> {
  let config: LexaflowConfig | undefined
  try {
    const locales = (opts.locales ?? '').split(',').map(locale => locale.trim()).filter(Boolean)
    if (locales.length === 0 || !opts.out) {
      logger.error('Required: --locales <list> and --out <file>')
      return 2
    }
    const out = resolve(opts.out)
    if (!OUTPUT_EXTENSIONS.has(extname(out).toLowerCase())) {
      logger.error('--out must end in .json, .json5, .yaml or .yml')
      return 2
    }
    const maxCost = positiveNumber(opts.maxCost, '--max-cost')
    const maxTerms = positiveNumber(opts.maxTerms, '--max-terms')
    for (const value of [maxCost, maxTerms]) {
      if (value instanceof Error) {
        logger.error(value.message)
        return 2
      }
    }

    const referenceMode = z.enum(GLOSSARY_REFERENCE_MODES).optional().safeParse(opts.referenceMode)
    if (!referenceMode.success) {
      logger.error(`Invalid --reference-mode: expected ${GLOSSARY_REFERENCE_MODES.join(', ')}`)
      return 2
    }

    const loaded = await loadLexaflowConfigWithSources({ configFile: opts.config, requireAiProvider: false })
    config = loaded.config
    const file = readGlossaryFile(out, locales)
    const existing = file.glossary
    const result = await createLoadedEngine(loaded).suggestGlossary({
      locales,
      existing,
      ...(opts.fromGlossary ? { fromGlossary: opts.fromGlossary } : {}),
      ...(referenceMode.data ? { referenceMode: referenceMode.data } : {}),
      ...(typeof maxTerms === 'number' ? { maxTerms: Math.floor(maxTerms) } : {}),
      ...(typeof maxCost === 'number' ? { maxCost } : {}),
      ...(opts.dry ? { dry: true } : {}),
    })

    logger.log(`${result.terms.length} candidate term(s)${opts.fromGlossary ? ` from the ${opts.fromGlossary} glossary` : ' from the source'}`)
    for (const error of result.errors) logger.error(`[${error.locale}] ${error.term}: ${error.error}`)
    for (const warning of result.warnings) logger.warn(`Warning: ${warning}`)
    const report = result.usage ?? result.estimate
    if (report) {
      const context = reportContext(config, report.total.model, report.total.billing)
      if (result.usage) logger.log(renderUsage(result.usage, context))
      if (result.estimate) logger.log(renderEstimate(result.estimate, context))
    }

    if (opts.dry) {
      logger.log(`Dry run: ${result.pending} term(s) to translate; nothing sent, ${opts.out} not written`)
      return 0
    }

    const added = Object.entries(result.added)
    if (added.length > 0) {
      mkdirSync(dirname(out), { recursive: true })
      // Entries of ai.glossary stay in the config; only the file's entries and new suggestions are written
      const written: Glossary = { ...existing }
      for (const [locale, entries] of added) written[locale] = sortedTerms({ ...entries, ...existing[locale] })
      const flat = locales.length === 1 && !opts.wrap && (file.flat || Object.keys(existing).length === 0)
      writeFileSync(out, serializeSourceFile(out, flat ? written[locales[0]!] ?? {} : written))
      const counts = added.map(([locale, entries]) => `${locale} +${Object.keys(entries).length}`).join(', ')
      logger.log(`Wrote ${opts.out}: ${counts}. Review it, then import it as ai.glossary.`)
    }
    else {
      logger.log(`Nothing to add; ${opts.out} unchanged`)
    }

    if (result.stopped) {
      logger.log(`${result.stopped.message}. ${result.stopped.pending} term(s) pending.`)
      return 4
    }
    return result.errors.length > 0 ? 3 : 0
  }
  catch (error) {
    const usage = getAdapterErrorUsage(error)
    if (usage) logger.log(renderUsage({ perLocale: {}, total: usage }, reportContext(config, usage.model, usage.billing)))
    if (isUserError(error)) {
      logger.error(error.message)
      return 2
    }
    logger.error('Glossary suggestion failed:', error)
    return 3
  }
}
