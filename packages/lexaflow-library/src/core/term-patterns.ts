import { localeLanguage } from './locale-language.js'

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

const wholeTermsGlobal = new Map<string, RegExp>()

/** Global copy of {@link wholeTermPattern} for `matchAll` (which copies the pattern), built once per term. */
export function wholeTermGlobalPattern(term: string): RegExp {
  return cached(wholeTermsGlobal, term, () => new RegExp(wholeTermPattern(term).source, 'giu'))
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

type InflectionGroup = 'slavic' | 'agglutinative' | 'german' | 'default'
type StemRule = { minStem: number; dropped: number; added: number; fleetingVowel: boolean }

/** Stem and suffix limits per language group */
const INFLECTION: Record<Exclude<InflectionGroup, 'german'>, StemRule> = {
  slavic: { minStem: 4, dropped: 2, added: 4, fleetingVowel: true },
  agglutinative: { minStem: 4, dropped: 2, added: 8, fleetingVowel: false },
  default: { minStem: 4, dropped: 2, added: 3, fleetingVowel: false },
}
const INFLECTION_GROUPS: Record<string, InflectionGroup> = {
  cs: 'slavic', sk: 'slavic', pl: 'slavic', ru: 'slavic', uk: 'slavic', bg: 'slavic', hr: 'slavic', sr: 'slavic', sl: 'slavic',
  tr: 'agglutinative', fi: 'agglutinative', hu: 'agglutinative', et: 'agglutinative',
  de: 'german',
}
/**
 * German case and plural endings: er + n covers the dative plural, nen the plural of -in, ns and ens the genitive of
 * weak nouns (Name, Herz). Umlaut plurals are not covered.
 */
const GERMAN_ENDINGS = '(?:e|en|n|s|es|er|ern|nen|ns|ens)?'
const SHORT_TERM = 3
const DEFAULT_ADDED = INFLECTION.default.added
const VOWELS = /[aeiouyáéíóúýěůąęôäöüаеёиоуыэюяіїє]/iu

function inflectionGroup(locale: string): InflectionGroup {
  return INFLECTION_GROUPS[localeLanguage(locale)] ?? 'default'
}

function stemPattern(letters: readonly string[], rule: StemRule): string {
  if (letters.length <= SHORT_TERM) return `${escapeRegExp(letters.join(''))}\\p{L}{0,${DEFAULT_ADDED}}`
  const stemLength = letters.length > rule.minStem ? Math.max(rule.minStem, letters.length - rule.dropped) : letters.length
  const dropped = letters.length - stemLength
  return `${escapeRegExp(letters.slice(0, stemLength).join(''))}\\p{L}{0,${dropped + rule.added}}`
}

/**
 * Word pattern: German takes the word plus one of its endings; other groups the word minus a few final letters, then a
 * few letters. Slavic words that end in a vowel and a consonant may also drop that vowel (cs `hrnek`, `hrnku`).
 */
function inflectedWord(word: string, group: InflectionGroup): string {
  if (group === 'german') return `${escapeRegExp(word)}${GERMAN_ENDINGS}`
  const rule = INFLECTION[group]
  const letters = [...word]
  const pattern = stemPattern(letters, rule)
  const last = letters.length - 1
  const lastLetter = letters[last] ?? ''
  if (!rule.fleetingVowel || letters.length <= SHORT_TERM || VOWELS.test(lastLetter) || !VOWELS.test(letters[last - 1] ?? '')) return pattern
  return `(?:${pattern}|${stemPattern([...letters.slice(0, last - 1), lastLetter], rule)})`
}

function letterCount(term: string): number {
  return term.match(/\p{L}/gu)?.length ?? 0
}

/** Whether `text` contains `term`, each word possibly inflected as the language of `locale` allows. */
export function containsInflected(text: string, term: string, locale: string): boolean {
  const group = inflectionGroup(locale)
  return inflectedTermPattern(term, word => inflectedWord(word, group), group)?.test(text) ?? false
}

const formPatterns = new Map<string, RegExp | null>()

/**
 * Global pattern of a source term form for term notes: a plain form like {@link containsInflected}, but a form of three
 * or fewer letters matches as a whole word only (also in German); `*head` the end of a longer word (a compound head,
 * inflected); `start*` the start of a word. `null` for an empty form. Use with `matchAll`, which copies
 * the pattern.
 */
export function termFormPattern(form: string, locale: string): RegExp | null {
  const group = inflectionGroup(locale)
  const key = `${group}\u0000${form}`
  const hit = formPatterns.get(key)
  if (hit !== undefined) return hit
  const trimmed = form.trim()
  let source: string | undefined
  if (trimmed.startsWith('*') && trimmed.length > 1) source = `\\p{L}+${inflectedWord(trimmed.slice(1), group)}`
  else if (trimmed.endsWith('*') && trimmed.length > 1) source = `${escapeRegExp(trimmed.slice(0, -1))}\\p{L}*`
  else if (letterCount(trimmed) > 0 && letterCount(trimmed) <= SHORT_TERM) source = escapeRegExp(trimmed)
  else if (trimmed.length > 0) source = trimmed.split(/\s+/).map(word => inflectedWord(word, group)).join('\\s+')
  const pattern = source === undefined ? null : new RegExp(`${BOUNDARY_BEFORE}${source}${BOUNDARY_AFTER}`, 'giu')
  if (formPatterns.size >= MAX_CACHED) formPatterns.clear()
  formPatterns.set(key, pattern)
  return pattern
}

/** Start and end of every match of a term form in `text` */
export function termFormSpans(text: string, form: string, locale: string): Array<{ start: number; end: number }> {
  const pattern = termFormPattern(form, locale)
  if (pattern === null) return []
  return Array.from(text.matchAll(pattern), match => ({ start: match.index, end: match.index + match[0].length }))
}
