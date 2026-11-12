import type { PluralForm, TranslationEntry } from '../types/entry.js'
import { entryId } from '../utils/composite-key.js'

const CLDR_ORDER: PluralForm[] = ['zero', 'one', 'two', 'few', 'many', 'other']

// Category order differs between V8 versions
export function requiredPluralForms(locale: string): PluralForm[] {
  const categories = new Set(new Intl.PluralRules(locale).resolvedOptions().pluralCategories)
  return CLDR_ORDER.filter(form => categories.has(form))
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
