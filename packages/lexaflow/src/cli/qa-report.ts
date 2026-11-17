import { QA_CHECKS } from '@bosdev/lexaflow-library'
import type { LeftoverWordCount, QaCheck, QaFinding } from '@bosdev/lexaflow-library'

export const DEFAULT_QA_LIMIT = 20
export const LEFTOVER_WORDS_LIMIT = 10



function location(finding: QaFinding): string {
  const variant = [finding.pluralForm, finding.contextVariant].filter(Boolean).join(', ')
  const key = finding.namespace ? `${finding.namespace}::${finding.key}` : finding.key
  return `[${finding.locale}] ${key}${variant ? ` (${variant})` : ''}`
}

/** Locale x check counts, only for checks with findings. */
export function renderQaSummary(findings: readonly QaFinding[], locales: readonly string[]): string[] {
  const checks = QA_CHECKS.filter(check => findings.some(finding => finding.check === check))
  if (checks.length === 0) return []
  const count = (locale: string | undefined, check: QaCheck): number =>
    findings.filter(finding => finding.check === check && (locale === undefined || finding.locale === locale)).length
  const width = Math.max(6, ...locales.map(locale => locale.length))
  const row = (label: string, values: number[]): string =>
    [label.padEnd(width), ...values.map((value, index) => String(value).padStart(checks[index]!.length))].join('  ').trimEnd()
  return [
    [''.padEnd(width), ...checks].join('  '),
    ...locales.map(locale => row(locale, checks.map(check => count(locale, check)))),
    row('Total', checks.map(check => count(undefined, check))),
  ]
}

/** Top leftover words; empty without leftover findings. */
export function renderLeftoverWords(words: readonly LeftoverWordCount[]): string[] {
  if (words.length === 0) return []
  const top = words.slice(0, LEFTOVER_WORDS_LIMIT)
  const width = Math.max(4, ...top.map(({ word }) => word.length))
  const countWidth = 'findings'.length
  return [
    'Most frequent leftover words (add a glossary term or a qa.leftover.ignore entry):',
    `  ${'word'.padEnd(width)}  findings  locales`,
    ...top.map(({ word, findings, locales }) => `  ${word.padEnd(width)}  ${String(findings).padStart(countWidth)}  ${locales.join(', ')}`),
    ...(words.length > top.length ? [`  ... ${words.length - top.length} more (--json lists them)`] : []),
  ]
}
