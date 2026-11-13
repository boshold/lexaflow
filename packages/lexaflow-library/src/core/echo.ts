/** Sources with fewer letters may stay unchanged (codes, units, short labels) */
export const MIN_LETTERS_FOR_UNCHANGED = 4
export const DEFAULT_ECHO_THRESHOLD = 0.8
const MIN_WORD_LETTERS = 4
const MIN_NEAR_ECHO_WORDS = 3

export interface EchoOptions {
  sourceLocale: string
  targetLocale: string
  /** Share of unchanged source words that makes a near echo; 1 disables near echoes */
  threshold: number
  /** `qa.unchangedAllowlist`, compared with `rawSource` */
  allowlist: readonly string[]
  /** Glossary terms of the target locale */
  glossary: Readonly<Record<string, string>>
  /** Source value as written in the source file */
  rawSource: string
}

export type EchoResult =
  | { kind: 'exact' }
  | { kind: 'near'; share: number }

function normalize(plain: string): string {
  return plain.toLowerCase().replace(/\s+/g, ' ').trim()
}

function letterCount(plain: string): number {
  return plain.match(/\p{L}/gu)?.length ?? 0
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function localeLanguage(locale: string): string {
  return (locale.split(/[-_]/)[0] ?? locale).toLowerCase()
}

/** Same text after normalising case and whitespace, for sources with at least four letters. */
export function isExactEcho(sourcePlain: string, targetPlain: string): boolean {
  return letterCount(sourcePlain) >= MIN_LETTERS_FOR_UNCHANGED && normalize(sourcePlain) === normalize(targetPlain)
}

/** Share of source words (four or more letters) found unchanged in the target; undefined below three such words. */
export function unchangedWordShare(sourcePlain: string, targetPlain: string): number | undefined {
  const words = (text: string): string[] => (text.match(/[\p{L}\p{M}]+/gu) ?? [])
    .filter(word => letterCount(word) >= MIN_WORD_LETTERS)
    .map(word => word.toLowerCase())
  const sourceWords = words(sourcePlain)
  if (sourceWords.length < MIN_NEAR_ECHO_WORDS) return undefined
  const targetWords = new Set(words(targetPlain))
  return sourceWords.filter(word => targetWords.has(word)).length / sourceWords.length
}

/**
 * Whether a translation repeats its source: exactly (case and whitespace aside) or mostly (near echo).
 * Texts are plain: placeholders, tags and linked messages removed.
 */
export function detectEcho(sourcePlain: string, targetPlain: string, options: EchoOptions): EchoResult | undefined {
  if (localeLanguage(options.sourceLocale) === localeLanguage(options.targetLocale)) return undefined
  if (options.allowlist.includes(options.rawSource)) return undefined
  const identityTerms = Object.entries(options.glossary)
    .filter(([term, translation]) => normalize(term) === normalize(translation) && term.trim().length > 0)
    .map(([term]) => new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(term.trim())}(?![\\p{L}\\p{N}_])`, 'giu'))
  const strip = (text: string): string => identityTerms.reduce((result, pattern) => result.replace(pattern, ' '), text)
  const source = strip(sourcePlain)
  const target = strip(targetPlain)
  if (isExactEcho(source, target)) return { kind: 'exact' }
  if (options.threshold >= 1) return undefined
  const share = unchangedWordShare(source, target)
  return share !== undefined && share >= options.threshold ? { kind: 'near', share } : undefined
}
