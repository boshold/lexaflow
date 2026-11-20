import { localeScript } from './encoding.js'

/** Zero-width space, byte order mark and word joiner: no language needs them in a message */
const STRIPPABLE = /[\u200B\uFEFF\u2060]/g
/** Zero-width non-joiner and joiner: part of the spelling in Arabic-script and Indic languages, never in these scripts */
const JOINERS = /[\u200C\u200D]/g
const JOINERLESS_SCRIPTS = new Set(['Latn', 'Cyrl', 'Grek'])

const NAMES: Record<string, string> = { '\u200B': 'U+200B', '\uFEFF': 'U+FEFF', '\u2060': 'U+2060', '\u200C': 'U+200C', '\u200D': 'U+200D' }

/** `target` without zero-width spaces, byte order marks and word joiners, unless the source has them too */
export function stripInvisible(source: string, target: string): string {
  return new RegExp(STRIPPABLE.source).test(source) ? target : target.replace(STRIPPABLE, '')
}

/** Invisible characters in `target` that the source does not have; joiners only in a Latin, Cyrillic or Greek locale */
export function invisibleCharacters(source: string, target: string, locale: string): string | undefined {
  const kinds = [STRIPPABLE, ...(JOINERLESS_SCRIPTS.has(localeScript(locale) ?? '') ? [JOINERS] : [])]
  const found = new Set(kinds.flatMap(kind => (target.match(kind) ?? []).filter(char => !source.includes(char))))
  return found.size === 0 ? undefined : `invisible characters ${[...found].map(char => NAMES[char] ?? char).join(', ')} the source does not have`
}
