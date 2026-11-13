import { adapterCapabilities, createEngine, createLogger, effectiveTier, isAiProvider, loadLexaflowConfig } from '@bosdev/lexaflow-library'
import type { AiProvider, LexaflowConfig, LoadConfigOptions, ProviderDetection, TranslateResult, TranslationAdapter, UsageBilling } from '@bosdev/lexaflow-library'
import type { TranslateCliOptions } from '../../options.js'
import { toTranslateOptions } from '../../options.js'
import { EXIT_CANCELLED, pickAiProvider } from '../provider-picker.js'
import { renderBudgetLine, renderEstimate, renderStop, renderUsage } from '../report.js'
import { isUserError } from '../user-error.js'

const logger = createLogger('cli')

const DEFERRABLE_AI_ERROR = /^AI_(?:PROVIDER_UNRESOLVED|KEY_MISSING)\b/

/** Stands in for an adapter that could not be built; fails only when a request is actually needed. */
function deferredAdapter(config: LexaflowConfig, error: Error): TranslationAdapter {
  const fail = (): Promise<never> => Promise.reject(error)
  return {
    name: typeof config.adapter === 'string' ? config.adapter : config.adapter.name,
    capabilities: adapterCapabilities(config.adapter),
    translateBatch: fail,
    estimate: fail,
    checkStatus: fail,
    validateConfig: () => { throw error },
  }
}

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
  if (result.estimate) logger.log(renderEstimate(result.estimate, context))
  const budgetLine = result.estimate && maxCost !== undefined
    ? renderBudgetLine(maxCost, result.estimate.total)
    : undefined
  if (budgetLine !== undefined) logger.log(budgetLine)
  if (result.stopped) logger.log(renderStop(result))
}

function reportContext(
  config: LexaflowConfig | undefined,
  model: string,
  billing: UsageBilling | undefined,
): { provider: string; tier: string } {
  const ai = config === undefined ? undefined : readRecord(config, 'ai')
  const provider = readString(ai, 'provider') ?? inferProvider(model)
  if (billing !== undefined) return { provider, tier: billing }
  const tier = readString(ai, 'tier')
  if (tier !== undefined) return { provider, tier }
  return { provider, tier: isAiProvider(provider) ? effectiveTier({ provider }) : 'free' }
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
