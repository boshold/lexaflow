const MAX_CACHED = 10_000
const BOUNDARY_BEFORE = '(?<![\\p{L}\\p{N}_])'
const BOUNDARY_AFTER = '(?![\\p{L}\\p{N}_])'

// Keyed by term (inflected: language group and term): assumes one `wordPattern` per group and one `isIdentity` per process
const wholeTerms = new Map<string, RegExp>()
const inflectedTerms = new Map<string, RegExp>()
const identityTerms = new WeakMap<Readonly<Record<string, string>>, RegExp[]>()

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function cached(cache: Map<string, RegExp>, term: string, build: () => RegExp): RegExp {
  const hit = cache.get(term)
  if (hit) return hit
  if (cache.size >= MAX_CACHED) cache.clear()
  const pattern = build()
  cache.set(term, pattern)
  return pattern
}

/** Case-insensitive whole-term pattern, built once per term. */
export function wholeTermPattern(term: string): RegExp {
  return cached(wholeTerms, term, () => new RegExp(`${BOUNDARY_BEFORE}${escapeRegExp(term)}${BOUNDARY_AFTER}`, 'iu'))
}

/**
 * Whole-term pattern whose words may carry suffix inflections; `wordPattern` turns one word into its pattern.
 * `group` names the `wordPattern` (a language group) and is part of the cache key.
 */
export function inflectedTermPattern(term: string, wordPattern: (word: string) => string, group = ''): RegExp | undefined {
  const words = term.trim().split(/\s+/).filter(Boolean)
  if (words.length === 0) return undefined
  return cached(inflectedTerms, `${group}\u0000${term}`, () => new RegExp(`${BOUNDARY_BEFORE}${words.map(wordPattern).join('\\s+')}${BOUNDARY_AFTER}`, 'iu'))
}

/** Global patterns of the glossary terms whose translation equals the term, built once per glossary object. */
export function identityTermPatterns(
  glossary: Readonly<Record<string, string>>,
  isIdentity: (term: string, translation: string) => boolean,
): RegExp[] {
  const hit = identityTerms.get(glossary)
  if (hit) return hit
  const patterns = Object.entries(glossary)
    .filter(([term, translation]) => isIdentity(term, translation) && term.trim().length > 0)
    .map(([term]) => new RegExp(`${BOUNDARY_BEFORE}${escapeRegExp(term.trim())}${BOUNDARY_AFTER}`, 'giu'))
  identityTerms.set(glossary, patterns)
  return patterns
}
