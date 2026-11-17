import type { AdapterCapabilities } from '../types/adapter.js'
import type { LexaflowConfig } from '../types/config.js'
import type { PluralForm, TranslationEntry } from '../types/entry.js'
import { entryId } from '../utils/composite-key.js'
import { requiredPluralForms } from './plural-profile.js'
export { integerPluralForms, pipePluralForms, pipePluralFormsFor, pipePluralTarget, pluralRuleForProfile, pluralRulesFor, requiredPluralForms, resolvePluralProfile } from './plural-profile.js'
export type { PipePluralMode, PipePluralOptions, PluralDecimals, PluralProfileInput, PluralRule, PluralRuleOptions, ResolvedPluralProfile } from './plural-profile.js'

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

export const DEFAULT_COUNT_VARIABLES: readonly string[] = ['count', 'n']

export interface CountMessageInput {
  sourceForms: number
  placeholderNames: readonly string[]
  countVariables: readonly string[]
  lockCount: boolean
  /** Form counts of the existing output values of this entry, per target locale */
  existingForms: ReadonlyMap<string, number>
  formsOf: (locale: string) => number
}

/**
 * A message whose translation needs the plural forms of its target locale: the source has pipe forms,
 * a count placeholder, an existing translation with exactly its locale's plural forms, or a lock entry
 * that remembers one of these.
 */
export function isCountMessage(input: CountMessageInput): boolean {
  if (input.sourceForms >= 2) return true
  if (input.sourceForms === 1 && input.placeholderNames.some(name => input.countVariables.includes(name))) return true
  for (const [locale, forms] of input.existingForms) {
    if (forms >= 2 && forms === input.formsOf(locale)) return true
  }
  return input.lockCount
}
