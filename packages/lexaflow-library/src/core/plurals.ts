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

export type PipePluralMode = 'source' | 'cldr'

export interface PipePluralOptions {
  mode: PipePluralMode
  sourceLocale: string
  targetLocale: string
  /** Per-locale form lists that replace the derived integer categories */
  overrides?: Record<string, PluralForm[]>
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
  const formsOf = (locale: string) => options.overrides?.[locale] ?? integerPluralForms(locale)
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
