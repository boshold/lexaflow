import { createEngine, defineConfig, type AdapterUsage, type AiProvider, type QaCheck, type LexaflowEngine, type TranslateOptions, type TranslateResult, type TranslationAdapter, type WatchSession } from '@bosdev/lexaflow-library'
import { pluralRulesFor, type PluralRule } from '@bosdev/lexaflow-library/plural-rules'
import { AI_PROVIDER_NAMES, REVIEW_CHECKS } from '@bosdev/lexaflow-library/option-values'

export const providers: readonly AiProvider[] = AI_PROVIDER_NAMES
export const checks: readonly QaCheck[] = REVIEW_CHECKS
export const unknownUsage: AdapterUsage = {
  requests: 1, inputTokens: null, outputTokens: null, cacheReadTokens: null,
  costUsd: 0, paidEquivalentUsd: null, model: 'declaration-consumer', billing: 'subscription',
}
export const translatedOptions: TranslateOptions = {
  mode: 'missing', humanEdits: 'preserve', locales: ['de'],
  signal: new AbortController().signal, deadlineAt: Date.now() + 1_000, shutdownTimeoutMs: 100,
}
export async function useEngine(adapter: TranslationAdapter): Promise<TranslateResult> {
  const config = defineConfig({ sourceLocale: 'en', sourceFiles: ['source.en.json'], targetLocales: ['de'], adapter })
  const engine: LexaflowEngine = createEngine(config, { cwd: '/synthetic-consumer' })
  await engine.validate()
  return engine.translate(translatedOptions)
}
export async function stopSession(session: WatchSession): Promise<void> {
  await session.stop()
  await session.closed
}
export const plural: PluralRule | undefined = pluralRulesFor(['de'], undefined, { mode: 'cldr', decimals: 'last' }).de

export async function inspectRecovery(context: import('@bosdev/lexaflow-library').GroupedRecoveryContext) {
  const { inspectGroupedProviderCost, recoverGroupedTransaction } = await import('@bosdev/lexaflow-library')
  const unknown: boolean = await inspectGroupedProviderCost(context)
  const result = await recoverGroupedTransaction(context, { acknowledgeProviderCost: false })
  const cost: 'unknown' | 'acknowledged' | undefined = result.providerCost
  return { unknown, cost }
}
