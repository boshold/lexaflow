import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createEngine, createLogger, leftoverWordCounts, loadLexaflowConfig, newQaFindings, parseQaBaseline, QA_CHECKS, serializeQaBaseline } from '@bosdev/lexaflow-library'
import type { LeftoverWordCount, QaCheck, QaFinding, QaResult } from '@bosdev/lexaflow-library'
import type { GlobalOptions } from '../../options.js'
import { isUserError } from '../user-error.js'

const logger = createLogger('cli')

export const DEFAULT_QA_LIMIT = 20
export const LEFTOVER_WORDS_LIMIT = 10

export interface QaCliOptions extends GlobalOptions {
  locales?: string
  keys?: string
  json?: boolean
  limit?: string
  all?: boolean
  baseline?: string
  writeBaseline?: string
  since?: string
  includeReviewed?: boolean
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

function failed(result: QaResult, findings: readonly QaFinding[], filtered: boolean): boolean {
  if (!filtered) return result.errors > 0
  return findings.some(finding => finding.severity === 'error' || finding.severity === 'warning')
}

export async function qaHandler(opts: QaCliOptions): Promise<number> {
  try {
    const limit = opts.all ? 'all' : parseLimit(opts.limit)
    if (limit === undefined) {
      logger.error('Invalid --limit: expected a whole number of 0 or more')
      return 2
    }
    if (opts.since !== undefined && (opts.baseline || opts.writeBaseline)) {
      logger.error('--since cannot be combined with --baseline or --write-baseline')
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
      ...(opts.since !== undefined && { since: opts.since }),
    })

    if (opts.writeBaseline) {
      writeFileSync(resolve(opts.writeBaseline), serializeQaBaseline(result.findings))
    }
    const baseline = opts.baseline ? parseQaBaseline(readFileSync(resolve(opts.baseline), 'utf8')) : undefined
    const findings = baseline ? newQaFindings(result.findings, baseline) : result.newFindings ?? result.findings
    const filtered = baseline !== undefined || result.newFindings !== undefined
    const open = findings.filter(finding => !finding.reviewed)
    const code = opts.writeBaseline || !failed(result, open, filtered) ? 0 : 1
    const shown = opts.includeReviewed ? findings : open
    const hidden = findings.length - open.length

    const leftoverWords = leftoverWordCounts(shown, config.sourceLocale)

    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ ...result, ...(filtered && { newFindings: findings }), leftoverWords }, null, 2)}\n`)
      return code
    }

    const summary = renderQaSummary(shown, Object.keys(result.checked))
    if (summary.length > 0) {
      for (const line of summary) logger.log(line)
      logger.log('')
    }
    const words = renderLeftoverWords(leftoverWords)
    if (words.length > 0) {
      for (const line of words) logger.log(line)
      logger.log('')
    }
    printFindings(shown, limit)
    logger.log(`QA: ${sum(result.checked)} value(s) checked, ${sum(result.missing)} without output, ${result.errors} error(s), ${result.warnings} warning(s), ${result.infos} info`)
    if (hidden > 0) {
      logger.log(opts.includeReviewed
        ? `${hidden} finding(s) accepted by review (listed above, they do not fail qa)`
        : `${hidden} finding(s) accepted by review (show with --include-reviewed)`)
    }
    if (baseline) {
      logger.log(`Baseline: ${findings.length} new finding(s), ${result.findings.length - findings.length} known`)
    }
    if (result.since !== undefined) {
      logger.log(`Since ${result.since}: ${findings.length} finding(s) on new or changed values, ${result.findings.length - findings.length} older finding(s) not shown`)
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
