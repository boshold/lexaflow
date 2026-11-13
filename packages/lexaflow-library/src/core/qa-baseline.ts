import { hash } from '../lock/hasher.js'
import type { QaFinding } from '../types/qa.js'

/** Stable id of a finding: locale, check, hash of the target and the entry id, tab separated. */
export function qaFindingFingerprint(finding: QaFinding): string {
  return [finding.locale, finding.check, hash(finding.target), finding.id].join('\t')
}

/** Baseline file content: one sorted, unique fingerprint per line. */
export function serializeQaBaseline(findings: readonly QaFinding[]): string {
  const lines = [...new Set(findings.map(qaFindingFingerprint))].sort()
  return lines.length > 0 ? `${lines.join('\n')}\n` : ''
}

export function parseQaBaseline(content: string): Set<string> {
  return new Set(content.split(/\r?\n/).filter(line => line.trim().length > 0 && !line.startsWith('#')))
}

/** Findings that are not in the baseline. */
export function newQaFindings(findings: readonly QaFinding[], baseline: ReadonlySet<string>): QaFinding[] {
  return findings.filter(finding => !baseline.has(qaFindingFingerprint(finding)))
}
