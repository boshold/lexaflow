import { adapterCapabilities, loadLexaflowConfig } from '@bosdev/lexaflow-library'
import type { LexaflowConfig, LoadConfigOptions, TranslationAdapter } from '@bosdev/lexaflow-library'
import { isUserError } from './user-error.js'

/** Config errors that only matter once a request is sent */
export const DEFERRABLE_AI_ERROR = /^AI_(?:PROVIDER_UNRESOLVED|KEY_MISSING)\b/

/** Stands in for an adapter that could not be built; fails only when a request is actually needed. */
export function deferredAdapter(config: LexaflowConfig, error: Error): TranslationAdapter {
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

/** Loads the config; a missing provider or key is deferred to the first request instead of failing here. */
export async function loadConfigDeferringAi(options: LoadConfigOptions): Promise<LexaflowConfig> {
  try {
    return await loadLexaflowConfig(options)
  }
  catch (error) {
    if (!isUserError(error) || !DEFERRABLE_AI_ERROR.test(error.message)) throw error
    const config = await loadLexaflowConfig({ ...options, requireAiProvider: false })
    return { ...config, adapter: deferredAdapter(config, error) }
  }
}
