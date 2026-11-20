import type { QaCheck, QaFinding } from '../types/qa.js'

/** Checks whose findings `review` sends: the text checks, `leftover` and `inconsistent` */
export const REVIEW_CHECKS = ['glossary', 'unchanged', 'length', 'capitalization', 'encoding', 'script', 'alphabet', 'leftover', 'inconsistent', 'plural-forms', 'quotes', 'invisible'] as const satisfies readonly QaCheck[]

/** `leftover` triggers a review at any severity: noisy as a CI gate, cheap as a review trigger */
const ANY_SEVERITY: ReadonlySet<QaCheck> = new Set(['leftover'])

const DEFAULT_REVIEW_CHECKS: ReadonlySet<QaCheck> = new Set(REVIEW_CHECKS)

export interface ReviewSelection {
  /** Checks named explicitly (`--checks`): selected from `info` on */
  named?: ReadonlySet<QaCheck>
  /** `warning`: only findings of severity warning or error, also for named checks and `leftover` */
  minSeverity?: 'info' | 'warning'
}

/**
 * `leftover` triggers a review at any severity, the other checks at warning or error. Checks named
 * explicitly (`--checks`) trigger at any severity, so info findings such as international words
 * (`unchanged`) or `inconsistent` are sent only on request. `minSeverity: 'warning'` overrides both.
 */
export function selects(finding: Pick<QaFinding, 'check' | 'severity'>, checks: ReadonlySet<QaCheck>, selection: ReviewSelection = {}): boolean {
  if (!checks.has(finding.check)) return false
  if (finding.severity !== 'info') return true
  if (selection.minSeverity === 'warning') return false
  return ANY_SEVERITY.has(finding.check) || selection.named?.has(finding.check) === true
}

/** Checks of the findings of one value that `review` sends; default all review checks. */
export function reviewSelectedChecks(
  findings: ReadonlyArray<Pick<QaFinding, 'check' | 'severity'>>,
  checks: ReadonlySet<QaCheck> = DEFAULT_REVIEW_CHECKS,
  selection: ReviewSelection = {},
): QaCheck[] {
  return findings.filter(finding => selects(finding, checks, selection)).map(finding => finding.check)
}
