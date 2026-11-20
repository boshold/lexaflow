import { runChecks } from './checks/registry.js'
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

/** Encoding and script write guards of the registry; protected tokens, links and markup do not contribute text. */
export function generatedTextFailures(sourceInput: string, translationInput: string, checks: TextChecks): GeneratedTextFailure[] {
  const enabled = { encoding: checks.encoding, script: checks.script }
  return runChecks('gate', {
    source: { raw: sourceInput, plain: plainText(sourceInput) },
    target: { raw: translationInput, plain: plainText(translationInput) },
    targetLocale: checks.targetLocale,
    qa: { script: { allow: [...checks.allow] } },
  }, { enabled: check => check === 'encoding' || check === 'script' ? enabled[check] : false })
    .flatMap(found => found.check === 'encoding' || found.check === 'script' ? [{ code: found.check, reason: found.reason }] : [])
}
