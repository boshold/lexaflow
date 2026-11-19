import { readFile } from 'node:fs/promises'
import { basename, extname, relative, resolve, sep } from 'node:path'
import { estimateAiRequest, estimateAiReview } from '../adapters/ai/estimate.js'
import { PROVIDER_INFO } from '../adapters/ai/provider-info.js'
import { resolveAiEstimateConfig } from '../config/ai-provider.js'
import { resolveAdapter } from '../adapters/registry.js'
import { buildDefaultConfig, defaultAdapter } from '../config/defaults.js'
import { loadedConfigFor, type LoadedLexaflowConfig } from '../config/loader.js'
import { DEFERRED_AI_KEYS, isAiProviderSelected, resolveAiEnv, resolveEngineConfig } from '../config/resolve.js'
import { normalizeAiFileConfig } from '../config/ai-normalize.js'
import { ConfigError, UsageError } from '../core/errors.js'
import { suggestGlossary } from '../core/glossary.js'
import { createGroupedAdoptionService } from '../core/grouped-adopt.js'
import { createGroupedTranslationService } from '../core/grouped-pipeline.js'
import { createGroupedQaService } from '../core/grouped-qa.js'
import { createGroupedReviewService } from '../core/grouped-review.js'
import { createGroupedInspectionServices } from '../core/grouped-status.js'
import { parseSourceCatalog } from '../core/source-catalog.js'
import { createGroupedMergeService } from '../lock/group-merge-service.js'
import type { ReviewRequest, TranslateBatchRequest, TranslationAdapter } from '../types/adapter.js'
import { GroupConfigSchema, type GroupEngine, type GroupEngineOptions } from '../types/group-engine.js'
import { resolveSourceFiles } from '../utils/glob.js'
import { matchNamespace } from '../utils/path-pattern.js'
import { createWatcher } from '../watch/watcher.js'
import type { LexaflowConfigInput } from './define-config.js'
import { composeGroupEngine } from './group-engine.js'

export function createEngine(configOverrides?: LexaflowConfigInput, options: GroupEngineOptions = {}): GroupEngine {
  const loaded = loadedConfigFor(configOverrides)
  const cwd = resolve(options.cwd ?? loaded?.cwd ?? process.cwd())
  const adapter = defaultAdapter(configOverrides ?? {})
  const config = resolveEngineConfig({ ...buildDefaultConfig(), ...configOverrides, ...(adapter === undefined ? {} : { adapter }) })
  if (loaded !== undefined) return createLoadedEngine({ ...loaded, config, cwd })
  const ai = isAiProviderSelected(config) ? config.ai : normalizeAiFileConfig(resolveAiEnv(configOverrides?.ai, DEFERRED_AI_KEYS))
  const adapterConfig = { ...config, ...(ai === undefined ? {} : { ai }) }
  return createLoadedEngine({
    config, cwd, configFiles: [],
    createAdapter: async () => resolveAdapter(adapterConfig.adapter, adapterConfig),
    estimateConfig: () => resolveAiEstimateConfig(ai ?? {}),
  })
}

export function createLoadedEngine(loaded: LoadedLexaflowConfig): GroupEngine {
  const cwd = resolve(loaded.cwd)
  const config = GroupConfigSchema.parse(loaded.config)
  const configFiles = loaded.configFiles.map(file => resolve(cwd, file))
  const sources = () => {
    const namespaces = new Map<string, string>()
    return resolveSourceFiles(config.sourceFiles, cwd).map(file => {
      const path = relative(cwd, file).split(sep).join('/')
      const namespace = config.source?.path === undefined ? basename(file, extname(file)) : matchNamespace(config.source.path, { locale: config.sourceLocale }, path)
      if (namespace === undefined) throw new ConfigError(`Source file ${path} does not match source.path "${config.source?.path}"`)
      const previous = namespaces.get(namespace)
      if (previous !== undefined) throw new ConfigError(`Source files ${previous} and ${file} both map to namespace "${namespace}"`)
      namespaces.set(namespace, file)
      return { file, namespace }
    })
  }
  const adapterFactory = () => {
    let pending: Promise<TranslationAdapter> | undefined
    return () => pending ??= loaded.createAdapter?.(loaded.config) ?? Promise.resolve(resolveAdapter(loaded.config.adapter, loaded.config))
  }
  const estimateConfig = config.adapter === 'ai' ? (loaded.estimateConfig?.(loaded.config) ?? resolveAiEstimateConfig(config.ai ?? {})) : undefined
  const ai = estimateConfig?.resolved ? estimateConfig.config : undefined
  const estimateOptions = ai === undefined ? undefined : { config: ai, model: ai.model ?? PROVIDER_INFO[ai.provider].defaultModel, reviewModel: ai.reviewModel }
  const custom = typeof config.adapter === 'string' ? undefined : config.adapter
  const estimateOffline = estimateOptions === undefined ? custom?.estimate?.bind(custom) : (request: TranslateBatchRequest) => estimateAiRequest(request, estimateOptions)
  const estimateReviewOffline = estimateOptions === undefined ? custom?.estimateReview?.bind(custom) : (request: ReviewRequest) => estimateAiReview(request, { ...estimateOptions, model: ai?.reviewModel ?? estimateOptions.model })
  const context = () => ({ config, cwd, configFiles, sources: sources(), createAdapter: adapterFactory() })
  let watcher: ReturnType<typeof createWatcher> | undefined
  const translate: GroupEngine['translate'] = async options => createGroupedTranslationService({ ...context(), estimateOffline })(options)
  return composeGroupEngine({
    translate,
    validate: async () => createGroupedInspectionServices(context()).validate(),
    status: async options => createGroupedInspectionServices(context()).status(options),
    qa: async options => createGroupedQaService(context())(options),
    adopt: async options => createGroupedAdoptionService(context())(options),
    review: async options => createGroupedReviewService({ ...context(), estimateOffline: estimateReviewOffline })(options),
    mergeLocks: createGroupedMergeService({ lockFile: config.lockFile, cwd }),
    suggestGlossary: async options => {
      if (options.locales.length === 0 || options.locales.includes(config.sourceLocale)) throw new UsageError('glossary suggest requires target locales')
      const glossary = config.ai?.glossary ?? {}
      if (options.fromGlossary !== undefined && Object.keys(glossary[options.fromGlossary] ?? {}).length === 0) throw new UsageError(`glossary suggest: ai.glossary has no entries for "${options.fromGlossary}"`)
      const catalogs = await Promise.all(sources().map(async source => parseSourceCatalog(source.file, await readFile(source.file, 'utf8'), { namespace: source.namespace, cwd, contextSeparator: config.contextSeparator })))
      return suggestGlossary({ sourceLocale: config.sourceLocale, entries: catalogs.flatMap(catalog => catalog.entries), glossary, getAdapter: adapterFactory(), estimateOffline: async request => estimateOffline?.(request) }, options)
    },
    watch: async translateOptions => {
      if (watcher !== undefined) return watcher.start()
      // Watch translates a few changed keys at a time; a batch would wait minutes to hours for them
      const current = createWatcher({ config, cwd, translate, translateOptions: { ...translateOptions, batch: false } })
      watcher = current
      try {
        const session = await current.start()
        const clear = () => { if (watcher === current) watcher = undefined }
        void session.closed.then(clear, clear)
        return session
      } catch (error) {
        if (watcher === current) watcher = undefined
        throw error
      }
    },
    stopWatch: async () => {
      const current = watcher
      await current?.stop()
      if (watcher === current) watcher = undefined
    },
  })
}
