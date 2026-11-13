import type { AdapterCapabilities } from '../types/adapter.js'
import type { LexaflowConfig } from '../types/config.js'
import type { PluralForm, TranslationEntry } from '../types/entry.js'
import { entryId } from '../utils/composite-key.js'

const CLDR_ORDER: PluralForm[] = ['zero', 'one', 'two', 'few', 'many', 'other']

// Category order differs between V8 versions
export function requiredPluralForms(locale: string): PluralForm[] {
  const categories = new Set(new Intl.PluralRules(locale).resolvedOptions().pluralCategories)
  return CLDR_ORDER.filter(form => categories.has(form))
}

/** Whether missing CLDR plural forms are generated per locale. Shared by `translate` and `adopt`. */
export function shouldExpandPlurals(
  config: Pick<LexaflowConfig, 'translation' | 'outputFormat'>,
  capabilities: AdapterCapabilities | undefined,
): boolean {
  const fillPluralForms = config.translation.fillPluralForms ?? config.outputFormat === 'i18next'
  return fillPluralForms && capabilities?.pluralGeneration === true
}

/** Entries expected in the output of `locale`, with generated plural forms when `expand` is set. */
export function entriesForLocale(
  entries: TranslationEntry[],
  locale: string,
  expand: boolean,
): TranslationEntry[] {
  return expand ? expectedForms(entries, locale) : entries
}

// 0 to 200 covers every category of ordinary counts; `many` for round millions (es, fr, it, pt) is left out
const INTEGER_PROBES = Array.from({ length: 201 }, (_, index) => index)

/**
 * Plural categories that counts from 0 to 200 reach, in CLDR order. `pluralCategories` also
 * lists decimal-only categories (cs and sk `many`, pl and ru `other`), which a count never selects.
 */
export function integerPluralForms(locale: string): PluralForm[] {
  const rules = new Intl.PluralRules(locale)
  const reached = new Set(INTEGER_PROBES.map(count => rules.select(count)))
  return CLDR_ORDER.filter(form => reached.has(form))
}

// Decimals with one fraction digit up to 10.9 reach every decimal-only category
const DECIMAL_PROBES = Array.from({ length: 110 }, (_, index) => index / 10 + 0.1).map(value => Math.round(value * 10) / 10)

export type PluralDecimals = 'last' | 'cldr'

/**
 * Pipe plural forms of a locale, in CLDR order. With `decimals: 'cldr'`, categories that only decimals select
 * (cs and sk `many`, pl and ru `other`) get their own form; with `'last'` they share the last form.
 */
export function pipePluralForms(locale: string, decimals: PluralDecimals = 'last'): PluralForm[] {
  if (decimals === 'last') return integerPluralForms(locale)
  const rules = new Intl.PluralRules(locale)
  const reached = new Set([...INTEGER_PROBES, ...DECIMAL_PROBES].map(count => rules.select(count)))
  return CLDR_ORDER.filter(form => reached.has(form))
}

/** vue-i18n plural rule: `(choice, choicesLength) => index of the pipe form`. */
export type PluralRule = (choice: number, choicesLength: number) => number

/**
 * vue-i18n `pluralRules` for `output.pipePlurals: 'cldr'` with `output.pluralDecimals: 'cldr'`: the index of
 * the form of the CLDR category of `choice`, for integers and decimals. A message with one form more than the
 * locale has categories starts with a zero form, used for 0.
 */
export function pluralRulesFor(
  locales: readonly string[],
  overrides?: Readonly<Record<string, PluralForm[]>>,
): Record<string, PluralRule> {
  return Object.fromEntries(locales.map((locale) => {
    const rules = new Intl.PluralRules(locale)
    const forms = overrides?.[locale] ?? pipePluralForms(locale, 'cldr')
    const withoutZero: PluralForm[] = forms.filter(form => form !== 'zero')
    const rule: PluralRule = (choice, choicesLength) => {
      const count = Math.abs(choice)
      const category = rules.select(count)
      if (choicesLength === forms.length + 1) {
        if (count === 0) return 0
        return withoutZero.indexOf(category) + 1
      }
      const index = forms.indexOf(category)
      return Math.min(index === -1 ? forms.length - 1 : index, choicesLength - 1)
    }
    return [locale, rule]
  }))
}

export type PipePluralMode = 'source' | 'cldr'

export interface PipePluralOptions {
  mode: PipePluralMode
  sourceLocale: string
  targetLocale: string
  /** Per-locale form lists that replace the derived categories */
  overrides?: Record<string, PluralForm[]>
  /** Own forms for decimal-only categories (`output.pluralDecimals`) */
  decimals?: PluralDecimals
}

/**
 * Expected pipe plural forms of a translation. `'source'` keeps the source count
 * (vue-i18n default rules). `'cldr'` maps a source with the source locale's forms to the
 * target locale's forms, and a source with one more form (a leading zero form) to `zero`
 * plus the target forms. Other sources keep their count.
 */
export function pipePluralTarget(
  sourceForms: number,
  options: PipePluralOptions,
): { forms: number; categories?: PluralForm[] } {
  if (options.mode === 'source' || sourceForms < 2) return { forms: sourceForms }
  const formsOf = (locale: string) => options.overrides?.[locale] ?? pipePluralForms(locale, options.decimals)
  const sourceCategories = formsOf(options.sourceLocale)
  const targetCategories = formsOf(options.targetLocale)
  if (sourceForms === sourceCategories.length) {
    return { forms: targetCategories.length, categories: targetCategories }
  }
  if (sourceForms === sourceCategories.length + 1) {
    const categories: PluralForm[] = ['zero', ...targetCategories.filter(form => form !== 'zero')]
    return { forms: categories.length, categories }
  }
  return { forms: sourceForms }
}

export function expectedForms(
  entries: TranslationEntry[],
  locale: string,
): TranslationEntry[] {
  const expected = [...entries]
  const existingIds = new Set(entries.map(entryId))
  const groups = new Map<string, TranslationEntry[]>()

  for (const entry of entries) {
    if (!entry.pluralForm) continue
    const groupId = `${entry.namespace}::${entry.key}::${entry.contextVariant ?? ''}`
    const group = groups.get(groupId) ?? []
    group.push(entry)
    groups.set(groupId, group)
  }

  const required = requiredPluralForms(locale)
  for (const group of groups.values()) {
    const other = group.find(entry => entry.pluralForm === 'other')
    if (!other) continue

    for (const pluralForm of required) {
      const generated: TranslationEntry = {
        ...other,
        pluralForm,
        generated: true,
      }
      const id = entryId(generated)
      if (existingIds.has(id)) continue
      existingIds.add(id)
      expected.push(generated)
    }
  }

  return expected
}
