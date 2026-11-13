import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createEngine, createLogger, loadLexaflowConfig, newQaFindings, parseQaBaseline, QA_CHECKS, serializeQaBaseline } from '@bosdev/lexaflow-library'
import type { QaCheck, QaFinding, QaResult } from '@bosdev/lexaflow-library'
import type { GlobalOptions } from '../../options.js'
import { isUserError } from '../user-error.js'

const logger = createLogger('cli')

export const DEFAULT_QA_LIMIT = 20

export interface QaCliOptions extends GlobalOptions {
  locales?: string
  keys?: string
  json?: boolean
  limit?: string
  all?: boolean
  baseline?: string
  writeBaseline?: string
}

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

function parseLimit(value: string | undefined): number | undefined {
  if (value === undefined) return DEFAULT_QA_LIMIT
  const limit = Number(value)
  return Number.isInteger(limit) && limit >= 0 ? limit : undefined
}

function sum(record: Record<string, number>): number {
  return Object.values(record).reduce((total, count) => total + count, 0)
}

function printFindings(findings: readonly QaFinding[], limit: number | 'all'): void {
  for (const check of QA_CHECKS) {
    const ofCheck = findings.filter(finding => finding.check === check)
    if (ofCheck.length === 0) continue
    logger.log(`${check} (${ofCheck[0]!.severity}, ${ofCheck.length})`)
    const listed = limit === 'all' ? ofCheck : ofCheck.slice(0, limit)
    for (const finding of listed) {
      logger.log(`  ${location(finding)}: ${finding.message}`)
      logger.log(`    source: ${finding.source}`)
      logger.log(`    target: ${finding.target}`)
    }
    if (listed.length < ofCheck.length) logger.log(`  ... ${ofCheck.length - listed.length} more (--all lists them)`)
  }
}

function failed(result: QaResult, findings: readonly QaFinding[], baseline: boolean): boolean {
  if (!baseline) return result.errors > 0
  return findings.some(finding => finding.severity === 'error' || finding.severity === 'warning')
}

export async function qaHandler(opts: QaCliOptions): Promise<number> {
  try {
    const limit = opts.all ? 'all' : parseLimit(opts.limit)
    if (limit === undefined) {
      logger.error('Invalid --limit: expected a whole number of 0 or more')
      return 2
    }
    if (opts.baseline && !existsSync(resolve(opts.baseline))) {
      logger.error(`Baseline file not found: ${opts.baseline} (create it with --write-baseline)`)
      return 2
    }
    const config = await loadLexaflowConfig({ configFile: opts.config, requireAiProvider: false })
    const locales = opts.locales?.split(',').map(locale => locale.trim()).filter(Boolean)
    const result = await createEngine(config).qa({
      ...(locales && locales.length > 0 ? { locales } : {}),
      ...(opts.keys ? { keys: opts.keys } : {}),
    })

    if (opts.writeBaseline) {
      writeFileSync(resolve(opts.writeBaseline), serializeQaBaseline(result.findings))
    }
    const baseline = opts.baseline ? parseQaBaseline(readFileSync(resolve(opts.baseline), 'utf8')) : undefined
    const findings = baseline ? newQaFindings(result.findings, baseline) : result.findings
    const code = opts.writeBaseline || !failed(result, findings, baseline !== undefined) ? 0 : 1

    if (opts.json) {
      process.stdout.write(`${JSON.stringify(baseline ? { ...result, newFindings: findings } : result, null, 2)}\n`)
      return code
    }

    const summary = renderQaSummary(findings, Object.keys(result.checked))
    if (summary.length > 0) {
      for (const line of summary) logger.log(line)
      logger.log('')
    }
    printFindings(findings, limit)
    logger.log(`QA: ${sum(result.checked)} value(s) checked, ${sum(result.missing)} without output, ${result.errors} error(s), ${result.warnings} warning(s), ${result.infos} info`)
    if (baseline) {
      logger.log(`Baseline: ${findings.length} new finding(s), ${result.findings.length - findings.length} known`)
    }
    if (opts.writeBaseline) logger.log(`Baseline: wrote ${result.findings.length} finding(s) to ${opts.writeBaseline}`)
    return code
  }
  catch (error) {
    if (isUserError(error)) {
      logger.error(error.message)
      return 2
    }
    logger.error('QA failed:', error)
    return 3
  }
}
