import { localeLanguage } from './echo.js'

export const DEFAULT_LEFTOVER_MIN_LENGTH = 5
/** Other locales whose output for the same entry keeps the word, as a share; at this share it is a name or an international word */
const KEPT_ELSEWHERE_SHARE = 0.5
const MIN_OTHER_LOCALES = 2
const MIN_STEM = 4
const MIN_TARGET_WORD = 4
const NON_WORDS = [
  /\b[a-z][a-z\d+.-]*:\/\/\S+/gi,
  /\bwww\.\S+/gi,
  /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g,
  /(?<!\S)(?:[a-z]:\\|~\/|\.{0,2}\/)\S*/gi,
  /(?<!\S)[\w-]+(?:\/[\w.-]+)*\.[a-z\d]{2,5}(?!\S)/g,
]

/** Inflection suffixes stripped per source language, longest first */
const SUFFIXES: Record<string, readonly string[]> = {
  de: ['en', 'er', 'es', 'e', 'n', 's'],
  en: ['es', 's'],
}

export interface LeftoverOptions {
  /** Shortest source word, in letters; default 5 */
  minLength?: number
  /** Words never reported */
  ignore?: string[]
}

export interface LeftoverContext {
  sourceLocale: string
  options?: LeftoverOptions
  /** `qa.unchangedAllowlist` */
  allowlist?: readonly string[]
  /** Glossary terms of the target locale */
  glossary?: Readonly<Record<string, string>>
}

/** Words of a text, split on non-letters (`_`, digits, punctuation) and camelCase. */
export function splitWords(text: string): string[] {
  const separated = text
    .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
    .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2')
  return separated.match(/[\p{L}\p{M}]+/gu) ?? []
}

/** Lower case with `ä/ö/ü/ß` written as `ae/oe/ue/ss`. */
export function normalizeWord(word: string): string {
  return word.toLowerCase().replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
}

export function stemWord(normalized: string, sourceLanguage: string): string {
  for (const suffix of SUFFIXES[localeLanguage(sourceLanguage)] ?? []) {
    if (normalized.endsWith(suffix) && normalized.length - suffix.length >= MIN_STEM) {
      return normalized.slice(0, -suffix.length)
    }
  }
  return normalized
}

/** Removes URLs, e-mail addresses, paths and file names. */
export function stripNonWords(text: string): string {
  return NON_WORDS.reduce((rest, pattern) => rest.replace(pattern, ' '), text)
}

function startsUpper(word: string): boolean {
  const first = word.charAt(0)
  return first !== first.toLowerCase()
}

function letters(word: string): number {
  return word.match(/\p{L}/gu)?.length ?? 0
}

/** Source-language words of one target locale, built from the project's own source values. */
export class LeftoverIndex {
  private constructor(
    private readonly words: ReadonlySet<string>,
    private readonly sourceLocale: string,
  ) {}

  /** `values`: plain source text and plain output text (placeholders and tags removed) of every entry of the locale */
  static build(values: ReadonlyArray<{ source: string; target?: string }>, ctx: LeftoverContext): LeftoverIndex {
    const minLength = ctx.options?.minLength ?? DEFAULT_LEFTOVER_MIN_LENGTH
    const key = (word: string): string => stemWord(normalizeWord(word), ctx.sourceLocale)
    const parsed = values.map(({ source, target }) => {
      const sourceWords = splitWords(stripNonWords(source))
      return {
        all: new Set(sourceWords.map(key)),
        candidates: new Set(sourceWords.filter(word => letters(word) >= minLength).map(key)),
        target: target === undefined ? undefined : new Set(splitWords(stripNonWords(target)).filter(word => letters(word) >= MIN_TARGET_WORD).map(key)),
      }
    })
    const sourceWords = new Set(parsed.flatMap(({ candidates }) => [...candidates]))
    // A source word the outputs use where their source does not have it is a word of the target language too
    const native = new Set<string>()
    for (const { all, target } of parsed) {
      for (const word of target ?? []) {
        if (sourceWords.has(word) && !all.has(word)) native.add(word)
      }
    }
    const excluded = new Set([
      ...(ctx.options?.ignore ?? []),
      ...(ctx.allowlist ?? []),
      ...Object.entries(ctx.glossary ?? {})
        .filter(([term, translation]) => normalizeWord(term) === normalizeWord(translation))
        .map(([term]) => term),
    ].flatMap(text => splitWords(text).map(key)))
    const words = new Set<string>()
    for (const word of sourceWords) {
      if (!native.has(word) && !excluded.has(word)) words.add(word)
    }
    return new LeftoverIndex(words, ctx.sourceLocale)
  }

  /**
   * Words of the source that the target keeps with the same case, as written in the target. Words that most
   * `otherTargets` (outputs of the same entry in other locales) keep too are names or international words.
   */
  find(source: string, target: string, otherTargets: readonly string[] = []): string[] {
    const key = (word: string): string => stemWord(normalizeWord(word), this.sourceLocale)
    const sourceCase = new Map<string, Set<boolean>>()
    for (const word of splitWords(stripNonWords(source))) {
      const k = key(word)
      if (!this.words.has(k)) continue
      const cases = sourceCase.get(k) ?? new Set<boolean>()
      cases.add(startsUpper(word))
      sourceCase.set(k, cases)
    }
    if (sourceCase.size === 0) return []
    let others: Array<Set<string>> | undefined
    const found: string[] = []
    for (const word of splitWords(stripNonWords(target))) {
      if (letters(word) < MIN_TARGET_WORD || found.includes(word)) continue
      const k = key(word)
      if (!sourceCase.get(k)?.has(startsUpper(word))) continue
      if (otherTargets.length >= MIN_OTHER_LOCALES) {
        others ??= otherTargets.map(other => new Set(splitWords(stripNonWords(other)).map(key)))
        if (others.filter(other => other.has(k)).length >= others.length * KEPT_ELSEWHERE_SHARE) continue
      }
      found.push(word)
    }
    return found
  }
}
