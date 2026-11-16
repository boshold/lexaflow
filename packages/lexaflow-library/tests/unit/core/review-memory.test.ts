import { describe, expect, it } from 'vitest'
import { REVIEW_CHECKS, reviewSelectedChecks } from '../../../src/core/review-memory.js'
import type { QaCheck, QaSeverity } from '../../../src/types/qa.js'

const all = new Set<QaCheck>(REVIEW_CHECKS)

describe('reviewSelectedChecks', () => {
  it('selects leftover at any severity, other checks from warning on', () => {
    const findings: Array<{ check: QaCheck; severity: QaSeverity }> = [
      { check: 'leftover', severity: 'info' },
      { check: 'inconsistent', severity: 'info' },
      { check: 'unchanged', severity: 'info' },
      { check: 'length', severity: 'info' },
      { check: 'glossary', severity: 'warning' },
    ]
    expect(reviewSelectedChecks(findings, all)).toEqual(['leftover', 'glossary'])
    expect(reviewSelectedChecks([{ check: 'inconsistent', severity: 'warning' }], all)).toEqual(['inconsistent'])
  })

  it('selects info findings of a check named with --checks', () => {
    const findings: Array<{ check: QaCheck; severity: QaSeverity }> = [{ check: 'unchanged', severity: 'info' }, { check: 'glossary', severity: 'warning' }]
    const named = new Set<QaCheck>(['unchanged'])
    expect(reviewSelectedChecks(findings, named, { named })).toEqual(['unchanged'])
  })

  it('selects only warnings and errors with minSeverity warning, also for named checks and leftover', () => {
    const findings: Array<{ check: QaCheck; severity: QaSeverity }> = [
      { check: 'unchanged', severity: 'info' },
      { check: 'unchanged', severity: 'warning' },
      { check: 'leftover', severity: 'info' },
    ]
    expect(reviewSelectedChecks(findings, all, { named: new Set<QaCheck>(['unchanged']), minSeverity: 'warning' })).toEqual(['unchanged'])
    expect(reviewSelectedChecks(findings, all, { named: new Set<QaCheck>(['unchanged']) })).toEqual(['unchanged', 'unchanged', 'leftover'])
  })
})
