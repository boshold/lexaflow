function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function containsWholeTerm(text: string, term: string): boolean {
  if (term.length === 0) return false
  return new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(term)}(?![\\p{L}\\p{N}_])`, 'iu').test(text)
}

export function filterGlossary(
  glossary: Record<string, Record<string, string>>,
  locale: string,
  texts: readonly string[],
): Record<string, string> {
  const localeGlossary = glossary[locale] ?? {}
  const entries = Object.entries(localeGlossary)
    .filter(([term]) => texts.some(text => containsWholeTerm(text, term)))
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)

  return Object.fromEntries(entries)
}
