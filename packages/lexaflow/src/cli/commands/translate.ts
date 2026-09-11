import { createEngine, createLogger, loadLexaflowConfig } from '@bosdev/lexaflow-library'
import type { LexaflowConfig, TranslateResult } from '@bosdev/lexaflow-library'
import type { TranslateCliOptions } from '../../options.js'
import { toTranslateOptions } from '../../options.js'
import { renderBudgetLine, renderEstimate, renderStop, renderUsage } from '../report.js'

const logger = createLogger('cli')

export async function translateHandler(opts: TranslateCliOptions): Promise<number> {
  let config: LexaflowConfig | undefined
  try {
    const maxCost = opts.maxCost === undefined ? undefined : Number(opts.maxCost)
    if (maxCost !== undefined && (!Number.isFinite(maxCost) || maxCost <= 0)) {
      logger.error('Invalid --max-cost: expected a positive number')
      return 2
    }

    config = await loadLexaflowConfig({
      configFile: opts.config,
      overrides: opts.provider ? { adapter: opts.provider } : undefined,
    })

    const engine = createEngine(config)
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
    printReports(result, config, maxCost ?? config.translation?.maxCost)

    if (result.stopped) return 4
    if (result.failed > 0) return 3
    if (opts.ci && result.errors.length > 0) return 1
    return 0
  } catch (error) {
    if (error instanceof Error && error.name === 'ConfigError') {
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

  const context = reportContext(config, report.total.model)
  if (result.usage) logger.log(renderUsage(result.usage, context))
  if (result.estimate) logger.log(renderEstimate(result.estimate, context))
  if (result.estimate && maxCost !== undefined) {
    logger.log(renderBudgetLine(maxCost, result.estimate.total))
  }
  if (result.stopped) logger.log(renderStop(result))
}

function reportContext(config: LexaflowConfig | undefined, model: string): { provider: string; tier: string } {
  const ai = config === undefined ? undefined : readRecord(config, 'ai')
  const provider = readString(ai, 'provider') ?? inferProvider(model)
  const tier = readString(ai, 'tier') ?? 'free'
  return { provider, tier }
}

function readRecord(value: object, key: string): Record<string, unknown> | undefined {
  const property = Reflect.get(value, key)
  return typeof property === 'object' && property !== null ? property : undefined
}

function readString(value: Record<string, unknown> | undefined, key: string): string | undefined {
  const property = value?.[key]
  return typeof property === 'string' ? property : undefined
}

function inferProvider(model: string): string {
  const separator = model.indexOf('/')
  if (separator > 0) return model.slice(0, separator)
  if (model.startsWith('mistral')) return 'mistral'
  return 'google'
}

function isRunStoppedError(error: unknown): error is Error & { result: TranslateResult } {
  if (!(error instanceof Error) || error.name !== 'RunStoppedError') return false
  const result = Reflect.get(error, 'result')
  return typeof result === 'object' && result !== null && Reflect.get(result, 'stopped') !== undefined
}
