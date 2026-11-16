import { createEngine, createLogger, FLAGGED_REVIEW_SHARE, loadLexaflowConfig } from '@bosdev/lexaflow-library'
import type { AiProvider, LexaflowConfig, LoadConfigOptions, ProviderDetection, TranslateResult } from '@bosdev/lexaflow-library'
import type { TranslateCliOptions } from '../../options.js'
import { toTranslateOptions } from '../../options.js'
import { EXIT_CANCELLED, pickAiProvider } from '../provider-picker.js'
import { renderAcceptedEchoes, renderBatchSizeChanges, renderReviewFlagged, renderBudgetLine, renderEstimate, renderStop, renderUsage, reportContext } from '../report.js'
import { isUserError } from '../user-error.js'
import { DEFERRABLE_AI_ERROR, deferredAdapter } from '../deferred-adapter.js'

const logger = createLogger('cli')

function isInteractive(opts: TranslateCliOptions): boolean {
  return !opts.ci && !opts.nonInteractive && !opts.check && process.stdin.isTTY === true && process.stdout.isTTY === true
}

export async function translateHandler(opts: TranslateCliOptions): Promise<number> {
  let config: LexaflowConfig | undefined
  let pickerCancelled = false
  async function onUnresolvedAiProvider(
    detections: ProviderDetection[],
    context: { configDir: string },
  ): Promise<AiProvider | undefined> {
    const picked = await pickAiProvider(detections, { cwd: context.configDir })
    pickerCancelled = picked === undefined
    return picked
  }

  try {
    const maxCost = opts.maxCost === undefined ? undefined : Number(opts.maxCost)
    if (maxCost !== undefined && (!Number.isFinite(maxCost) || maxCost <= 0)) {
      logger.error('Invalid --max-cost: expected a positive number')
      return 2
    }

    const loadOptions: LoadConfigOptions = {
      configFile: opts.config,
      overrides: opts.provider ? { adapter: opts.provider } : undefined,
      aiProvider: opts.aiProvider,
      aiModel: opts.aiModel,
    }
    // Provider and key are only needed when something is pending
    let adapterError: Error | undefined
    if (opts.check) {
      config = await loadLexaflowConfig({ ...loadOptions, requireAiProvider: false })
    }
    else {
      try {
        config = await loadLexaflowConfig({ ...loadOptions, ...(isInteractive(opts) ? { onUnresolvedAiProvider } : {}) })
      }
      catch (error) {
        if (pickerCancelled || !isUserError(error) || !DEFERRABLE_AI_ERROR.test(error.message)) throw error
        adapterError = error
        config = await loadLexaflowConfig({ ...loadOptions, requireAiProvider: false })
      }
    }

    if (opts.includeAdopted && !opts.force) {
      logger.warn('--include-adopted has no effect without --force')
    }

    const engine = createEngine(adapterError ? { ...config, adapter: deferredAdapter(config, adapterError) } : config)
    const translateOptions = toTranslateOptions(opts)

    if (opts.watch) {
      await engine.watch(translateOptions)
      return 0
    }

    const result = await engine.translate(translateOptions)

    if (result.errors.length > 0) {
      for (const err of result.errors) {
        logger.error(`[${err.locale}] ${err.key}: ${err.error}`)
      }
    }

    const parts = [`${result.translated} translated`, `${result.skipped} skipped`, `${result.failed} failed`]
    if (result.pending > 0) parts.splice(1, 0, `${result.pending} pending`)
    logger.log(`Done: ${parts.join(', ')} (${result.duration}ms)`)
    if (result.handWritten !== undefined) {
      logger.log(`Hand-written: ${result.handWritten.join(', ')} (only missing and source-changed values are translated)`)
    }
    if (result.countPending !== undefined && result.countPending > 0) {
      logger.log(`${result.countPending} count message(s) need plural forms`)
    }
    printReports(result, config, maxCost ?? config.translation?.maxCost)

    if (opts.check && result.pending > 0) {
      logger.error(`Check failed: ${result.pending} translation(s) pending`)
      return 3
    }
    if (result.stopped) return 4
    if (result.failed > 0) return 3
    if (opts.ci && result.errors.length > 0) return 1
    return 0
  } catch (error) {
    if (pickerCancelled) return EXIT_CANCELLED
    if (isUserError(error)) {
      logger.error(error.message)
      return 2
    }
    if (isRunStoppedError(error)) {
      printStoppedResult(error.result, config, opts.maxCost === undefined ? config?.translation?.maxCost : Number(opts.maxCost))
      return 4
    }
    logger.error('Translation failed:', error)
    return 3
  }
}

function printStoppedResult(result: TranslateResult, config?: LexaflowConfig, maxCost?: number): void {
  for (const error of result.errors) {
    logger.error(`[${error.locale}] ${error.key}: ${error.error}`)
  }
  const parts = [`${result.translated} translated`, `${result.failed} failed`]
  if (result.pending > 0) parts.splice(1, 0, `${result.pending} pending`)
  logger.log(`Done: ${parts.join(', ')} (${result.duration}ms)`)
  printReports(result, config, maxCost)
}

function printReports(result: TranslateResult, config?: LexaflowConfig, maxCost?: number): void {
  const report = result.usage ?? result.estimate
  if (!report) {
    if (result.stopped) logger.log(renderStop(result))
    return
  }

  const context = reportContext(config, report.total.model, report.total.billing)
  if (result.usage) logger.log(renderUsage(result.usage, context))
  const flaggedLine = renderReviewFlagged(result)
  if (flaggedLine !== undefined) logger.log(flaggedLine)
  const echoLine = renderAcceptedEchoes(result)
  if (echoLine !== undefined) logger.log(echoLine)
  const batchSizeLine = renderBatchSizeChanges(result)
  if (batchSizeLine !== undefined) logger.log(batchSizeLine)
  if (result.estimate) logger.log(renderEstimate(result.estimate, context))
  if (result.estimate && config?.ai?.review === 'flagged') {
    logger.log(`Review: flagged items only; the estimate assumes ${Math.round(FLAGGED_REVIEW_SHARE * 100)}% of the items are flagged`)
  }
  const budgetLine = result.estimate && maxCost !== undefined
    ? renderBudgetLine(maxCost, result.estimate.total)
    : undefined
  if (budgetLine !== undefined) logger.log(budgetLine)
  if (result.stopped) logger.log(renderStop(result))
}

function isRunStoppedError(error: unknown): error is Error & { result: TranslateResult } {
  if (!(error instanceof Error) || error.name !== 'RunStoppedError') return false
  const result = Reflect.get(error, 'result')
  return typeof result === 'object' && result !== null && Reflect.get(result, 'stopped') !== undefined
}
