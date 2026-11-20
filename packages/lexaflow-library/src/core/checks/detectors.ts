import type { Certainty } from './registry.js'

export interface Detection {
  message: string
  certainty: Certainty
}

const ESCAPED_UNICODE = /\\u([0-9a-fA-F]{4})/
const LOST_ESCAPE = /(?<=\p{L})u([0-9a-fA-F]{4})|u([0-9a-fA-F]{4})(?=\p{L})/u
// oxlint-disable-next-line no-control-regex -- detects C0 control characters
const C0 = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/
const LITERAL_ESCAPE = /\\[ntr"]/
const DOUBLE_SPACE = /\S {2,}\S/
const DOUBLE_ENTITY = /&amp;(?:amp|lt|gt|quot|apos|nbsp|#\d+|#x[0-9a-fA-F]+);/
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
  const escaped = ESCAPED_UNICODE.exec(target)
  const escapedHex = escaped?.[1]
  if (escaped && escapedHex !== undefined && !source.includes(escaped[0])) {
    return { message: `escaped character "${escaped[0]}" (${String.fromCodePoint(parseInt(escapedHex, 16))})`, certainty: 'certain' }
  }
  const lost = LOST_ESCAPE.exec(target)
  const hex = lost?.[1] ?? lost?.[2]
  if (!lost || hex === undefined || source.includes(lost[0])) return undefined
  const code = parseInt(hex, 16)
  const char = String.fromCodePoint(code)
  return /\p{L}/u.test(char) && code > 0x7F ? { message: `"${lost[0]}" looks like a lost escape of "${char}"`, certainty: 'likely' } : undefined
}

/** C0 controls, literal `\n`, `\t`, `\"` and doubled spaces the source does not have */
export function controlCharacters(source: string, target: string, rawSource: string, rawTarget: string): Detection | undefined {
  const control = C0.exec(target)?.[0]
  if (control !== undefined && !source.includes(control)) {
    return { message: `control character U+${(control.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}`, certainty: 'certain' }
  }
  for (const char of ['\n', '\t', '\r']) {
    if (target.includes(char) && !source.includes(char)) return { message: `${JSON.stringify(char)} the source does not have`, certainty: 'certain' }
  }
  const escape = LITERAL_ESCAPE.exec(target)
  if (escape && !source.includes(escape[0])) return { message: `literal "${escape[0]}"`, certainty: 'certain' }
  if (DOUBLE_SPACE.test(rawTarget) && !DOUBLE_SPACE.test(rawSource)) return { message: 'doubled spaces', certainty: 'likely' }
  return undefined
}

/** Double-escaped entities (`&amp;amp;`) or entities the source does not have */
export function entityDamage(source: string, target: string): Detection | undefined {
  const double = DOUBLE_ENTITY.exec(target)
  if (double && !source.includes(double[0])) return { message: `double-escaped entity "${double[0]}"`, certainty: 'certain' }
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

function words(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
}

/** A word or the whole text given twice */
export function duplication(source: string, target: string): Detection | undefined {
  const repeated = REPEATED_WORD.exec(target)
  if (repeated && !REPEATED_WORD.test(source)) return { message: `"${repeated[0]}" repeats a word`, certainty: 'likely' }
  const list = words(target)
  const half = list.length / 2
  if (Number.isInteger(half) && half >= 3 && list.slice(0, half).join(' ') === list.slice(half).join(' ')) {
    const own = words(source)
    const sourceHalf = own.length / 2
    if (!(Number.isInteger(sourceHalf) && own.slice(0, sourceHalf).join(' ') === own.slice(sourceHalf).join(' '))) return { message: 'the text is given twice', certainty: 'likely' }
  }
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
