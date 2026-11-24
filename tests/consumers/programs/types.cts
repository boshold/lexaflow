import library = require('@bosdev/lexaflow-library')
import pluralLibrary = require('@bosdev/lexaflow-library/plural-rules')
import optionValues = require('@bosdev/lexaflow-library/option-values')

export const providers: readonly library.AiProvider[] = optionValues.AI_PROVIDER_NAMES
export const checks: readonly library.QaCheck[] = optionValues.REVIEW_CHECKS
export const unknownUsage: library.AdapterUsage = {
  requests: 1, inputTokens: null, outputTokens: null, cacheReadTokens: null,
  costUsd: 0, paidEquivalentUsd: null, model: 'declaration-consumer', billing: 'subscription',
}
export const translatedOptions: library.TranslateOptions = {
  mode: 'missing', humanEdits: 'preserve', locales: ['de'],
  signal: new AbortController().signal, deadlineAt: Date.now() + 1_000, shutdownTimeoutMs: 100,
}
export async function useEngine(adapter: library.TranslationAdapter): Promise<library.TranslateResult> {
  const config = library.defineConfig({ sourceLocale: 'en', sourceFiles: ['source.en.json'], targetLocales: ['de'], adapter })
  const engine: library.LexaflowEngine = library.createEngine(config, { cwd: '/synthetic-consumer' })
  await engine.validate()
  return engine.translate(translatedOptions)
}
export async function stopSession(session: library.WatchSession): Promise<void> {
  await session.stop()
  await session.closed
}
export const plural: pluralLibrary.PluralRule | undefined = pluralLibrary.pluralRulesFor(['de'], undefined, { mode: 'cldr', decimals: 'last' }).de

export async function inspectRecovery(context: library.GroupedRecoveryContext) {
  const unknown: boolean = await library.inspectGroupedProviderCost(context)
  const result: library.GroupedRecoveryResult = await library.recoverGroupedTransaction(context)
  return { unknown, cost: result.providerCost }
}
