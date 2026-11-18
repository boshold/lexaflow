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
