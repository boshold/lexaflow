import { localeLanguage } from './echo.js'
import type { AdapterEstimate, AdapterUsage, TranslateBatchRequest, TranslationAdapter } from '../types/adapter.js'
import type { TranslationEntry } from '../types/entry.js'
import { compareCodeUnits } from '../utils/compare.js'
import { getErrorUsage, withUsage, priorSpend, sumEstimate, sumUsage } from './usage.js'

export type Glossary = Record<string, Record<string, string>>
export type GlossaryReferenceMode = 'hint' | 'pivot' | 'none'
export const GLOSSARY_REFERENCE_MODES = ['hint', 'pivot', 'none'] as const

export interface SuggestGlossaryOptions {
  /** Target locales to draft entries for */
  locales: string[]
  /** Take the candidate terms from this locale's glossary instead of extracting them from the source */
  fromGlossary?: string
  /**
   * How the `fromGlossary` translation goes into the request: `hint` as the meaning only, `pivot` adds the
   * English glossary entry, `none` sends the term alone. Default: `pivot` with an `en` glossary, else `hint`.
   */
  referenceMode?: GlossaryReferenceMode
  /** Most candidate terms extracted from the source (default 50) */
  maxTerms?: number
  /** Estimate only; send nothing */
  dry?: boolean
  maxCost?: number
  /** Entries already in the output file; kept as they are */
  existing?: Glossary
}

export interface SuggestGlossaryResult {
  /** Candidate source terms */
  terms: string[]
  /** Existing plus added entries for every requested locale */
  glossary: Glossary
  /** Only the entries added in this run */
  added: Glossary
  /** Terms that still need a translation, over all locales */
  pending: number
  errors: Array<{ locale: string; term: string; error: string }>
  /** Locales of another language family that copied the reference translation for most terms */
  warnings: string[]
  estimate?: { perLocale: Record<string, AdapterEstimate>; total: AdapterEstimate }
  usage?: { perLocale: Record<string, AdapterUsage>; total: AdapterUsage }
  stopped?: { reason: 'quota' | 'budget' | 'fatal'; message: string; pending: number }
}

export interface SuggestGlossaryContext {
  sourceLocale: string
  entries: TranslationEntry[]
  /** `ai.glossary` from the config */
  glossary: Glossary
  getAdapter: () => TranslationAdapter | Promise<TranslationAdapter>
  estimateOffline?: (request: TranslateBatchRequest) => Promise<AdapterEstimate | undefined>
}

export const DEFAULT_MAX_TERMS = 50
const MAX_LABEL_WORDS = 3
const MAX_LABEL_LENGTH = 40
const GLOSSARY_CONTEXT = 'Glossary term of this application. Translate it as the short, consistent term to use everywhere in the user interface, without a trailing period.'
const MARKUP = /\{[^{}]*\}|<[^<>]*>|@(?:\.\w+)?:[\w.-]+|\$t\([^)]*\)/g
const HAS_MARKUP = new RegExp(MARKUP.source)
/** Share of suggestions equal to the reference translation above which a locale of another language family is reported */
const COPY_WARNING_SHARE = 0.3
const LANGUAGE_FAMILIES: Record<string, readonly string[]> = {
  germanic: ['de', 'en', 'nl', 'af', 'da', 'sv', 'no', 'nb', 'nn', 'is', 'lb', 'fy'],
  romance: ['es', 'fr', 'it', 'pt', 'ro', 'ca', 'gl', 'oc'],
  slavic: ['cs', 'sk', 'pl', 'ru', 'uk', 'be', 'bg', 'mk', 'sr', 'hr', 'bs', 'sl'],
  baltic: ['lt', 'lv'],
  uralic: ['fi', 'et', 'hu'],
  turkic: ['tr', 'az', 'kk', 'uz', 'ky', 'tk'],
}
const LABEL = /^\p{L}[\p{L}\p{N}'-]*(?: [\p{L}\p{N}][\p{L}\p{N}'-]*){0,2}$/u

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function wholeTermPattern(term: string): RegExp {
  return new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(term)}(?![\\p{L}\\p{N}_])`, 'iu')
}

function asLabel(value: string): string | undefined {
  const text = value.trim()
  if (text.length === 0 || text.length > MAX_LABEL_LENGTH || HAS_MARKUP.test(text)) return undefined
  return LABEL.test(text) && text.split(' ').length <= MAX_LABEL_WORDS ? text : undefined
}

/**
 * Candidate terms: short labels (up to three words, no placeholders) that occur in at least two source
 * values, as the whole value or as a whole word group inside a longer one. Most frequent first.
 */
export function extractGlossaryTerms(values: readonly string[], maxTerms = DEFAULT_MAX_TERMS): string[] {
  const labels = new Map<string, string>()
  for (const value of values) {
    const label = asLabel(value)
    if (label !== undefined && !labels.has(label.toLowerCase())) labels.set(label.toLowerCase(), label)
  }
  const texts = values.map(value => value.replace(MARKUP, ' '))
  const scored = [...labels.values()].map((term) => {
    const pattern = wholeTermPattern(term)
    return { term, count: texts.filter(text => pattern.test(text)).length }
  })
  return scored
    .filter(({ count }) => count >= 2)
    .sort((a, b) => b.count - a.count || compareCodeUnits(a.term, b.term))
    .slice(0, Math.max(0, maxTerms))
    .map(({ term }) => term)
}

function exampleFor(term: string, values: readonly string[]): string | undefined {
  const pattern = wholeTermPattern(term)
  return values.find(value => value.trim().toLowerCase() !== term.toLowerCase() && pattern.test(value))
}

function languageFamily(locale: string): string {
  const language = localeLanguage(locale)
  return Object.entries(LANGUAGE_FAMILIES).find(([, languages]) => languages.includes(language))?.[0] ?? language
}

function referenceNote(
  reviewed: string | undefined,
  english: string | undefined,
  referenceLocale: string | undefined,
  mode: GlossaryReferenceMode,
): string[] {
  if (mode === 'none' || reviewed === undefined) return []
  return [
    `Meaning (${referenceLocale} translation; do not copy it unless it is a proper noun): ${reviewed}`,
    ...(mode === 'pivot' && english !== undefined && referenceLocale !== 'en' ? [`English: ${english}`] : []),
  ]
}

/** Locales of another language family than the reference whose suggestions mostly copy the reference translation. */
export function copiedReferenceLocales(
  added: Glossary,
  reference: Readonly<Record<string, string>>,
  referenceLocale: string,
): string[] {
  const lower = (value: string): string => value.trim().toLowerCase()
  return Object.entries(added).filter(([locale, entries]) => {
    if (languageFamily(locale) === languageFamily(referenceLocale)) return false
    // A reference equal to the term (a name) may be copied
    const compared = Object.entries(entries).filter(([term]) => reference[term] !== undefined && lower(reference[term]) !== lower(term))
    const copied = compared.filter(([term, value]) => lower(value) === lower(reference[term]!)).length
    return compared.length > 0 && copied / compared.length > COPY_WARNING_SHARE
  }).map(([locale]) => locale)
}

function hasTerm(glossary: Record<string, string>, term: string): boolean {
  const lower = term.toLowerCase()
  return Object.keys(glossary).some(existing => existing.toLowerCase() === lower)
}

function sorted(record: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(record).sort(([a], [b]) => compareCodeUnits(a, b)))
}

export async function suggestGlossary(
  ctx: SuggestGlossaryContext,
  options: SuggestGlossaryOptions,
): Promise<SuggestGlossaryResult> {
  const values = ctx.entries.filter(entry => !entry.isRaw).map(entry => entry.value)
  const reference = options.fromGlossary === undefined ? undefined : ctx.glossary[options.fromGlossary] ?? {}
  const english = localeLanguage(ctx.sourceLocale) === 'en' ? undefined : ctx.glossary.en
  const referenceMode = options.referenceMode ?? (english !== undefined ? 'pivot' : 'hint')
  const terms = reference === undefined
    ? extractGlossaryTerms(values, options.maxTerms)
    : Object.keys(reference).sort(compareCodeUnits)

  const glossary: Glossary = {}
  const requests: Array<{ locale: string; request: TranslateBatchRequest; terms: string[] }> = []
  for (const locale of options.locales) {
    // Existing entries win: the output file first, then ai.glossary
    const existing = { ...ctx.glossary[locale], ...options.existing?.[locale] }
    glossary[locale] = sorted(existing)
    const missing = terms.filter(term => !hasTerm(existing, term))
    if (missing.length === 0) continue
    requests.push({
      locale,
      terms: missing,
      request: {
        sourceLocale: ctx.sourceLocale,
        targetLocale: locale,
        texts: missing.map((term, index) => {
          // The example goes into the note: context plus example would make one request per term
          const example = exampleFor(term, values)
          const reviewed = reference?.[term]
          const note = [
            ...(example !== undefined ? [`Used in: ${example}`] : []),
            ...referenceNote(reviewed, english?.[term], options.fromGlossary, referenceMode),
          ].join('\n')
          return {
            id: `glossary::${index}`,
            key: 'glossary',
            value: term,
            context: GLOSSARY_CONTEXT,
            ...(note.length > 0 && { note }),
          }
        }),
      },
    })
  }

  const pending = requests.reduce((total, item) => total + item.terms.length, 0)
  const result: SuggestGlossaryResult = { terms, glossary, added: {}, pending, errors: [], warnings: [] }
  if (requests.length === 0) return result

  if (options.dry || options.maxCost !== undefined) {
    const adapter = ctx.estimateOffline === undefined ? await ctx.getAdapter() : undefined
    const estimateRequest = ctx.estimateOffline ?? adapter?.estimate?.bind(adapter)
    if (estimateRequest) {
      const perLocale: Record<string, AdapterEstimate> = {}
      let total: AdapterEstimate | undefined
      for (const { locale, request } of requests) {
        const estimate = await estimateRequest(request)
        if (estimate === undefined) continue
        perLocale[locale] = estimate
        total = total ? sumEstimate(total, estimate) : estimate
      }
      if (total) result.estimate = { perLocale, total }
    }
  }
  if (options.dry) return result

  const total = result.estimate?.total
  if (options.maxCost !== undefined && total && total.billing !== 'subscription') {
    const message = total.paidEquivalentUsd === null
      ? `Cannot enforce maxCost: no price data for ${total.model}`
      : total.paidEquivalentUsd > options.maxCost
        ? `Estimate $${total.paidEquivalentUsd.toFixed(2)} exceeds budget $${options.maxCost.toFixed(2)}; nothing sent`
        : undefined
    if (message !== undefined) return { ...result, stopped: { reason: 'budget', message, pending } }
  }

  const adapter = await ctx.getAdapter()
  const usagePerLocale: Record<string, AdapterUsage> = {}
  let totalUsage: AdapterUsage | undefined
  let remaining = pending
  for (const { locale, request, terms: localeTerms } of requests) {
    const previousSpend = priorSpend(totalUsage)
    if (options.maxCost !== undefined && previousSpend === null && totalUsage?.billing !== 'subscription') {
      result.stopped = { reason: 'budget', message: 'Cannot enforce maxCost: previous usage is unknown', pending: remaining }
      break
    }
    if (options.maxCost !== undefined && previousSpend === null) result.warnings.push('Cannot enforce maxCost: previous usage is unknown; continuing (subscription run)')
    let batch: Awaited<ReturnType<TranslationAdapter['translateBatch']>>
    try {
      batch = await adapter.translateBatch({
        ...request,
        ...(options.maxCost !== undefined
          ? { budget: { maxCostUsd: options.maxCost, spentUsd: previousSpend ?? 0 } }
          : {}),
      })
    } catch (error) {
      const usage = getErrorUsage(error)
      if (usage) {
        usagePerLocale[locale] = usage
        totalUsage = totalUsage ? sumUsage(totalUsage, usage) : usage
      }
      throw totalUsage === undefined ? error : withUsage(error, totalUsage)
    }
    const termById = new Map(request.texts.map((text, index) => [text.id, localeTerms[index]!]))
    const added: Record<string, string> = {}
    for (const translation of batch.translations) {
      const term = termById.get(translation.id)
      const value = translation.translatedValue.trim()
      if (term === undefined || value.length === 0) continue
      added[term] = value
    }
    for (const error of batch.errors ?? []) {
      const term = termById.get(error.id)
      if (term !== undefined) result.errors.push({ locale, term, error: error.error })
    }
    remaining -= Object.keys(added).length
    if (Object.keys(added).length > 0) {
      result.added[locale] = sorted(added)
      glossary[locale] = sorted({ ...added, ...glossary[locale] })
    }
    if (batch.usage) {
      usagePerLocale[locale] = batch.usage
      totalUsage = totalUsage ? sumUsage(totalUsage, batch.usage) : batch.usage
    }
    if (batch.aborted) {
      result.stopped = { ...batch.aborted, pending: remaining }
      break
    }
  }
  result.pending = remaining
  if (reference !== undefined && options.fromGlossary !== undefined) {
    result.warnings.push(...copiedReferenceLocales(result.added, reference, options.fromGlossary)
      .map(locale => `${locale}: most suggestions equal the ${options.fromGlossary} reference; review them, or suggest again with reference mode none`))
  }
  if (totalUsage) result.usage = { perLocale: usagePerLocale, total: totalUsage }
  return result
}
