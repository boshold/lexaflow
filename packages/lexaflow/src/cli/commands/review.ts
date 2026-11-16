import { existsSync, readFileSync } from 'node:fs'
import { z } from 'zod'
import { resolve } from 'node:path'
import { createEngine, createLogger, loadLexaflowConfig, parseQaBaseline, REVIEW_CHECKS } from '@bosdev/lexaflow-library'
import type { LexaflowConfig, QaCheck, ReviewLocaleResult, ReviewRunResult } from '@bosdev/lexaflow-library'
import type { GlobalOptions } from '../../options.js'
import { renderBudgetLine, renderEstimate, renderUsage, reportContext } from '../report.js'
import { isUserError } from '../user-error.js'

const logger = createLogger('cli')

export interface ReviewCliOptions extends GlobalOptions {
  locales?: string
  keys?: string
  checks?: string
  baseline?: string
  json?: boolean
  nonInteractive?: boolean
  maxCost?: string
  recheck?: boolean
  minSeverity?: string
}

const MinSeveritySchema = z.enum(['info', 'warning'])

function list(value: string | undefined): string[] | undefined {
  const items = value?.split(',').map(item => item.trim()).filter(Boolean)
  return items && items.length > 0 ? items : undefined
}

function isReviewCheck(check: string): check is QaCheck {
  return REVIEW_CHECKS.some(reviewCheck => reviewCheck === check)
}

function renderLocale(result: ReviewLocaleResult, dry: boolean): string {
  const { skipped } = result
  if (skipped.handWritten !== undefined) {
    return `${result.locale}: hand-written locale, not reviewed (${skipped.handWritten} with findings)`
  }
  const counts = dry
    ? [`${result.toReview} to review`]
    : [
        `${result.reviewed} reviewed`,
        `${result.corrected} corrected`,
        `${result.unchanged} unchanged`,
        ...(result.dropped > 0 ? [`${result.dropped} correction(s) dropped`] : []),
        ...(result.failed > 0 ? [`${result.failed} failed`] : []),
        ...(result.notSent > 0 ? [`${result.notSent} not sent (stopped)`] : []),
      ]
  const skips = [
    ...(skipped.adopted > 0 ? [`${skipped.adopted} adopted`] : []),
    ...(skipped.pending > 0 ? [`${skipped.pending} pending`] : []),
    ...(skipped.drifted > 0 ? [`${skipped.drifted} drifted`] : []),
    ...(skipped.structural > 0 ? [`${skipped.structural} structural`] : []),
    ...(skipped.reviewed > 0 ? [`${skipped.reviewed} accepted earlier (--recheck sends them)`] : []),
  ]
  return `${result.locale}: ${result.selected} with findings, ${counts.join(', ')}${skips.length > 0 ? `; skipped ${skips.join(', ')}` : ''}`
}

function stopHint(result: ReviewRunResult, dry: boolean): string {
  if (dry) return 'Raise --max-cost to run it.'
  const sent = result.locales.some(locale => locale.reviewed > 0)
  return sent ? 'Corrections so far are written; raise --max-cost or rerun later.' : 'Raise --max-cost or rerun later.'
}

function printReport(result: ReviewRunResult, config: LexaflowConfig, maxCost: number | undefined, dry: boolean): void {
  for (const locale of result.locales) logger.log(renderLocale(locale, dry))
  const report = result.usage ?? result.estimate
  if (report) {
    const context = reportContext(config, report.total.model, report.total.billing)
    if (result.usage) logger.log(renderUsage(result.usage, context))
    if (result.estimate) logger.log(renderEstimate(result.estimate, context))
    const budgetLine = result.estimate && maxCost !== undefined ? renderBudgetLine(maxCost, result.estimate.total) : undefined
    if (budgetLine !== undefined) logger.log(budgetLine)
  }
  if (dry) logger.log('Dry run: nothing sent, nothing written')
  if (result.stopped) logger.log(`Stopped: ${result.stopped.message}. ${stopHint(result, dry)}`)
}

export async function reviewHandler(opts: ReviewCliOptions): Promise<number> {
  try {
    const maxCost = opts.maxCost === undefined ? undefined : Number(opts.maxCost)
    if (maxCost !== undefined && (!Number.isFinite(maxCost) || maxCost <= 0)) {
      logger.error('Invalid --max-cost: expected a positive number')
      return 2
    }
    const minSeverity = opts.minSeverity === undefined ? undefined : MinSeveritySchema.safeParse(opts.minSeverity)
    if (minSeverity && !minSeverity.success) {
      logger.error('Invalid --min-severity: expected info or warning')
      return 2
    }
    const checks = list(opts.checks)
    const unknown = checks?.filter(check => !isReviewCheck(check)) ?? []
    if (unknown.length > 0) {
      logger.error(`Invalid --checks: ${unknown.join(', ')}; reviewed checks are ${REVIEW_CHECKS.join(', ')}`)
      return 2
    }
    if (opts.baseline && !existsSync(resolve(opts.baseline))) {
      logger.error(`Baseline file not found: ${opts.baseline}`)
      return 2
    }

    const config = await loadLexaflowConfig({ configFile: opts.config })
    const locales = list(opts.locales)
    const result = await createEngine(config).review({
      ...(locales && { locales }),
      ...(opts.keys && { keys: opts.keys }),
      ...(checks && { checks: checks.filter(isReviewCheck) }),
      ...(opts.baseline && { baseline: parseQaBaseline(readFileSync(resolve(opts.baseline), 'utf8')) }),
      ...(opts.dry && { dry: true }),
      ...(maxCost !== undefined && { maxCost }),
      ...(opts.recheck && { recheck: true }),
      ...(minSeverity?.success && { minSeverity: minSeverity.data }),
    })

    if (opts.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    else printReport(result, config, maxCost ?? config.translation?.maxCost, opts.dry === true)

    if (result.stopped) return 4
    if (result.locales.some(locale => locale.failed > 0)) return 3
    return 0
  }
  catch (error) {
    if (isUserError(error)) {
      logger.error(error.message)
      return 2
    }
    logger.error('Review failed:', error)
    return 3
  }
}
