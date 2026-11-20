import { misDecoded, misDecodedFinding } from './encoding.js'
import { foreignScriptLetters } from './script.js'
import { detectLinkedMessages } from './tokenizer.js'

export interface TextChecks {
  targetLocale: string
  encoding: boolean
  script: boolean
  /** Unpaired double quotes fail new model output (adapter only) */
  quotes?: boolean
  /** Zero-width characters the source does not have: stripped (U+200B, U+FEFF, U+2060) or failed (joiners); adapter only */
  invisible?: boolean
  /** `qa.script.allow` of the target locale */
  allow: readonly string[]
}

export interface GeneratedTextFailure {
  code: 'encoding' | 'script'
  reason: string
}

export const MARKUP_PATTERN = /<[^>]*>|<\/?x[^>]*(?:>|$)/g

/** Text without placeholder tokens, linked messages and markup. */
export function plainText(value: string): string {
  const withoutLinks = detectLinkedMessages(value).reduce((text, link) => text.replace(link.raw, ' '), value)
  return withoutLinks
    .replace(/<x id="\d+">[^<]*<\/x>/g, ' ')
    .replace(MARKUP_PATTERN, ' ')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
}

/** Shared write guards; protected tokens, links and markup do not contribute text. */
export function generatedTextFailures(sourceInput: string, translationInput: string, checks: TextChecks): GeneratedTextFailure[] {
  const source = plainText(sourceInput)
  const translation = plainText(translationInput)
  const failures: GeneratedTextFailure[] = []
  const locale = checks.targetLocale
  // Only certain findings: real words can look like a short own-script finding, which qa reports instead
  const garbled = checks.encoding ? misDecodedFinding(translation, locale) : undefined
  if (garbled?.certain === true && misDecoded(source, locale) === undefined) {
    failures.push({ code: 'encoding', reason: `encoding: mis-decoded characters "${garbled.text}"; write every character as proper Unicode text` })
  }
  const foreign = checks.script ? foreignScriptLetters(source, translation, locale, checks.allow) : []
  if (foreign.length > 0) {
    failures.push({ code: 'script', reason: `script: letters of a script ${locale} does not use (${foreign.join(' ')}); write the text in the script of ${locale}` })
  }
  return failures
}
