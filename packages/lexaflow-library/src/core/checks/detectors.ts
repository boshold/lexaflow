import type { Certainty } from './registry.js'

export interface Detection {
  message: string
  certainty: Certainty
}

const ESCAPED_UNICODE = /\\u([0-9a-fA-F]{4})/g
const LOST_ESCAPE = /(?<=\p{L})u([0-9a-fA-F]{4})|u([0-9a-fA-F]{4})(?=\p{L})/gu
// oxlint-disable-next-line no-control-regex -- detects C0 control characters
const C0 = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g
const LITERAL_ESCAPE = /\\[ntr"]/g
const DOUBLE_SPACE = /\S {2,}\S/
const DOUBLE_ENTITY = /&amp;(?:amp|lt|gt|quot|apos|nbsp|#\d+|#x[0-9a-fA-F]+);/g
const ENTITY = /&(?:amp|lt|gt|quot|apos|nbsp|#\d+|#x[0-9a-fA-F]+);/g
const LABEL = /^\s*(?:translation|translated|übersetzung|traduction|traducción|tradução|traduzione|vertaling|tłumaczenie|překlad|перевод|переклад|翻訳|翻译|译文|번역)\s*[:：]/iu
const MARKDOWN = /\*\*[^*]+\*\*|__[^_]+__|`[^`]+`|^\s*(?:#{1,6} |[-*] |```)/mu
const WRAPPERS: ReadonlyArray<readonly [string, string]> = [['"', '"'], ['“', '”'], ['„', '“'], ['«', '»'], ['\'', '\''], ['「', '」'], ['『', '』'], ['(', ')'], ['[', ']']]
const NOTE = /\((?:[^()]*\b(?:note|formal|informal|literally|lit\.|wörtlich|förmlich|informell|formel|littéralement)\b[^()]*)\)\s*$/iu
const REPEATED_WORD = /(?<![\p{L}\p{N}])([\p{L}\p{N}]{4,})\s+\1(?![\p{L}\p{N}])/iu
const SENTENCE_END = /[.!?。！？…]+(?=\s|$)/gu
const TERMINAL = /[\p{Po}\p{Pf}\p{Pe}]$/u
const NO_SPACE_SCRIPTS = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u

/** `š` or a lost escape (`Deu0161tník`) the source does not have */
export function escapedUnicode(source: string, target: string): Detection | undefined {
  for (const [sequence, hex] of target.matchAll(ESCAPED_UNICODE)) {
    if (hex && !source.includes(sequence)) {
      return { message: `escaped character "${sequence}" (${String.fromCodePoint(parseInt(hex, 16))})`, certainty: 'certain' }
    }
  }
  for (const [sequence, left, right] of target.matchAll(LOST_ESCAPE)) {
    const hex = left ?? right
    if (!hex || source.includes(sequence)) continue
    const code = parseInt(hex, 16)
    const char = String.fromCodePoint(code)
    if (code > 0x7F && /\p{L}/u.test(char)) return { message: `"${sequence}" looks like a lost escape of "${char}"`, certainty: 'likely' }
  }
  return undefined
}

/** C0 controls, literal `\n`, `\t`, `\"` and doubled spaces the source does not have */
export function controlCharacters(source: string, target: string, rawSource: string, rawTarget: string): Detection | undefined {
  const control = target.match(C0)?.find(char => !source.includes(char))
  if (control !== undefined) {
    return { message: `control character U+${control.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`, certainty: 'certain' }
  }
  for (const char of ['\n', '\t', '\r']) {
    if (target.includes(char) && !source.includes(char)) return { message: `${JSON.stringify(char)} the source does not have`, certainty: 'certain' }
  }
  const escape = target.match(LITERAL_ESCAPE)?.find(char => !source.includes(char))
  if (escape) return { message: `literal "${escape}"`, certainty: 'certain' }
  if (DOUBLE_SPACE.test(rawTarget) && !DOUBLE_SPACE.test(rawSource)) return { message: 'doubled spaces', certainty: 'likely' }
  return undefined
}

/** Double-escaped entities (`&amp;amp;`) or entities the source does not have */
export function entityDamage(source: string, target: string): Detection | undefined {
  const double = target.match(DOUBLE_ENTITY)?.find(entity => !source.includes(entity))
  if (double) return { message: `double-escaped entity "${double}"`, certainty: 'certain' }
  const sourceEntities = new Set(source.match(ENTITY) ?? [])
  const added = (target.match(ENTITY) ?? []).find(entity => !sourceEntities.has(entity))
  if (added === undefined) return undefined
  // `&amp;` for a bare `&` of the source is an escape too many
  const certain = added === '&amp;' && source.includes('&')
  return { message: `HTML entity "${added}" the source does not have`, certainty: certain ? 'certain' : 'likely' }
}

/** Answer artefacts: markdown, a label prefix, wrapping quotes or a note the source does not have */
export function answerArtefact(source: string, target: string): Detection | undefined {
  const likely = (message: string): Detection => ({ message, certainty: 'likely' })
  if (MARKDOWN.test(target) && !MARKDOWN.test(source)) return likely('markdown formatting')
  if (LABEL.test(target) && !LABEL.test(source)) return likely('a label before the translation')
  const trimmed = target.trim()
  const sourceTrimmed = source.trim()
  for (const [open, close] of WRAPPERS) {
    const wraps = (text: string) => text.length > open.length + close.length && text.startsWith(open) && text.endsWith(close)
    if (wraps(trimmed) && !wraps(sourceTrimmed) && !trimmed.slice(open.length, -close.length).includes(close)) return likely(`wrapped in ${open}${close}`)
  }
  if (NOTE.test(trimmed) && !NOTE.test(sourceTrimmed)) return likely('a note in parentheses')
  return undefined
}

function repeatedHalves(text: string, minWords: number): boolean {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
  const half = words.length / 2
  return Number.isInteger(half) && half >= minWords && words.slice(0, half).every((word, index) => word === words[index + half])
}

/** A word or the whole text given twice */
export function duplication(source: string, target: string): Detection | undefined {
  const repeated = REPEATED_WORD.exec(target)
  if (repeated && !REPEATED_WORD.test(source)) return { message: `"${repeated[0]}" repeats a word`, certainty: 'likely' }
  if (repeatedHalves(target, 3) && !repeatedHalves(source, 1)) return { message: 'the text is given twice', certainty: 'likely' }
  return undefined
}

/** A sentence cut off: the source ends a sentence, the target neither ends one nor keeps the source's sentences or length */
export function truncation(source: string, target: string): Detection | undefined {
  const sourceText = source.trim()
  const targetText = target.trim()
  if (targetText.length === 0 || !/[.!?。！？…]$/u.test(sourceText) || TERMINAL.test(targetText)) return undefined
  const sentences = (text: string) => (text.match(SENTENCE_END) ?? []).length
  const fewer = sentences(sourceText) >= 2 && sentences(targetText) < sentences(sourceText)
  const short = sourceText.length >= 40 && !NO_SPACE_SCRIPTS.test(targetText) && targetText.length / sourceText.length < 0.5
  return fewer || short ? { message: 'the text ends mid-sentence; the source ends with a full stop', certainty: 'likely' } : undefined
}
