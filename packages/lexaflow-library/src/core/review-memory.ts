import type { QaCheck, QaFinding } from '../types/qa.js'

/** Checks whose findings `review` sends: the text checks and `leftover` */
export const REVIEW_CHECKS = ['glossary', 'unchanged', 'length', 'capitalization', 'encoding', 'leftover'] as const satisfies readonly QaCheck[]

const DEFAULT_REVIEW_CHECKS: ReadonlySet<QaCheck> = new Set(REVIEW_CHECKS)

/** `leftover` triggers a review at any severity; the other checks at warning or error */
export function selects(finding: Pick<QaFinding, 'check' | 'severity'>, checks: ReadonlySet<QaCheck>): boolean {
  if (!checks.has(finding.check)) return false
  return finding.check === 'leftover' || finding.severity !== 'info'
}

/** Checks of the findings of one value that `review` sends; default all review checks. */
export function reviewSelectedChecks(findings: ReadonlyArray<Pick<QaFinding, 'check' | 'severity'>>, checks: ReadonlySet<QaCheck> = DEFAULT_REVIEW_CHECKS): QaCheck[] {
  return findings.filter(finding => selects(finding, checks)).map(finding => finding.check)
}
