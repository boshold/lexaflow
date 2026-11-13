import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, extname, resolve } from 'node:path'
import { createEngine, createLogger, parseSourceFile, serializeSourceFile } from '@bosdev/lexaflow-library'
import type { Glossary } from '@bosdev/lexaflow-library'
import { z } from 'zod'
import type { GlobalOptions } from '../../options.js'
import { loadConfigDeferringAi } from '../deferred-adapter.js'
import { renderEstimate, renderUsage, reportContext } from '../report.js'
import { isUserError } from '../user-error.js'


const logger = createLogger('cli')

const GlossaryFileSchema = z.record(z.string(), z.record(z.string(), z.string()))
const OUTPUT_EXTENSIONS = new Set(['.json', '.json5', '.yaml', '.yml'])

export interface GlossarySuggestCliOptions extends GlobalOptions {
  locales?: string
  out?: string
  fromGlossary?: string
  maxTerms?: string
  maxCost?: string
}

function readGlossaryFile(path: string): Glossary {
  if (!existsSync(path)) return {}
  const parsed = GlossaryFileSchema.safeParse(parseSourceFile(path, readFileSync(path, 'utf-8')))
  if (!parsed.success) throw new Error(`${path}: expected { "<locale>": { "<term>": "<translation>" } }`)
  return parsed.data
}

function positiveNumber(value: string | undefined, name: string): number | undefined | Error {
  if (value === undefined) return undefined
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : new Error(`Invalid ${name}: expected a positive number`)
}

export async function glossarySuggestHandler(opts: GlossarySuggestCliOptions): Promise<number> {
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

    const config = await loadConfigDeferringAi({ configFile: opts.config })
    const existing = readGlossaryFile(out)
    const result = await createEngine(config).suggestGlossary({
      locales,
      existing,
      ...(opts.fromGlossary ? { fromGlossary: opts.fromGlossary } : {}),
      ...(typeof maxTerms === 'number' ? { maxTerms: Math.floor(maxTerms) } : {}),
      ...(typeof maxCost === 'number' ? { maxCost } : {}),
      ...(opts.dry ? { dry: true } : {}),
    })

    logger.log(`${result.terms.length} candidate term(s)${opts.fromGlossary ? ` from the ${opts.fromGlossary} glossary` : ' from the source'}`)
    for (const error of result.errors) logger.error(`[${error.locale}] ${error.term}: ${error.error}`)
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
      writeFileSync(out, serializeSourceFile(out, { ...existing, ...result.glossary }))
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
    if (isUserError(error)) {
      logger.error(error.message)
      return 2
    }
    logger.error('Glossary suggestion failed:', error)
    return 3
  }
}
