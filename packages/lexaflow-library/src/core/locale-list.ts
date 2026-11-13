import type { LocaleList } from '../types/qa.js'

/** Entries for a target locale: a plain list applies to every locale; a map gives `'*'` plus the locale's own entries. */
export function localeListFor(list: LocaleList | undefined, locale: string): string[] {
  if (list === undefined) return []
  if (Array.isArray(list)) return list
  return [...list['*'] ?? [], ...list[locale] ?? []]
}
