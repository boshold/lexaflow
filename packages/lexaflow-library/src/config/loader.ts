import { SUPPORTED_EXTENSIONS, loadConfig } from 'c12'
import { createDefu } from 'defu'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import { ConfigError } from '../core/errors.js'
import type {
  AiConfig,
  AiFileConfig,
  AiProvider,
  LexaflowConfig,
  ProviderDetection,
  ProviderSelection,
} from '../types/config.js'
import { resolveEnvVars } from '../utils/env.js'
import { createLogger } from '../utils/logger.js'
import type { LexaflowConfigInput } from '../api/define-config.js'
import type { ValidationIssue } from '../types/validation.js'
import { inspectConfigKeys } from './unknown-keys.js'
import { normalizeAiFileConfig } from './ai-normalize.js'
import { resolveAiProvider, resolveAiEstimateConfig, selectAiProvider } from './ai-provider.js'
import type { AiProviderSelectionInput } from './ai-provider.js'
import { buildConfigDefaults, defaultAdapter } from './defaults.js'
import { DEFERRED_AI_KEYS, parseEnvResolvedConfig, resolveAiEnv, resolveDeeplEnv, deferDeeplKey, isDeeplKeyDeferred, resolveDeferredDeeplKey } from './resolve.js'

const logger = createLogger('config')

const LOCAL_CONFIG_NAME = 'lexaflow.config.local'
/** Extensions c12 tries for `lexaflow.config.local.*`, in lookup order. */
export const LOCAL_CONFIG_EXTENSIONS: readonly string[] = SUPPORTED_EXTENSIONS
const RecordSchema = z.record(z.string(), z.unknown())
const loadedConfigs = new WeakMap<object, LoadedLexaflowConfig>()

const provenanceFields = ['ai', 'deepl', 'output', 'translation', 'validation', 'watch', 'interpolation', 'sourceFiles', 'targetLocales']

export function loadedConfigFor(input: unknown): LoadedLexaflowConfig | undefined {
  if (typeof input !== 'object' || input === null) return undefined
  const direct = loadedConfigs.get(input)
  let loaded = direct
  let replacedDeepl = false
  for (const field of ['ai', 'deepl']) {
    const value: unknown = Reflect.get(input, field)
    if (typeof value !== 'object' || value === null) continue
    const related = loadedConfigs.get(value)
    if (related === undefined && field === 'deepl' && Reflect.get(input, 'adapter') === 'deepl') {
      replacedDeepl = true
      continue
    }
    if (related === undefined || loaded !== undefined && loaded !== related) return undefined
    loaded = related
  }
  if (loaded === undefined && replacedDeepl) {
    const candidates = provenanceFields.flatMap(field => {
      const value: unknown = Reflect.get(input, field)
      const related = typeof value === 'object' && value !== null ? loadedConfigs.get(value) : undefined
      return related === undefined ? [] : [related]
    })
    if (candidates.length < 2 || candidates.some(candidate => candidate !== candidates[0])) return undefined
    loaded = candidates[0]
  }
  if (loaded === undefined) return undefined
  for (const field of provenanceFields) {
    const value: unknown = Reflect.get(input, field)
    if (typeof value !== 'object' || value === null) continue
    const related = loadedConfigs.get(value)
    if (related !== undefined && related !== loaded) return undefined
  }
  return loaded
}

function applyConfigEdits(original: unknown, baseline: unknown, current: unknown): unknown {
  if (isDeepStrictEqual(baseline, current)) return original
  const before = RecordSchema.safeParse(baseline)
  const after = RecordSchema.safeParse(current)
  if (!before.success || !after.success) return current
  const source = RecordSchema.safeParse(original)
  const values = new Map(Object.entries(source.success ? source.data : {}))
  for (const key of new Set([...Object.keys(before.data), ...Object.keys(after.data)])) {
    if (!Object.hasOwn(after.data, key)) values.delete(key)
    else if (!isDeepStrictEqual(before.data[key], after.data[key])) values.set(key, applyConfigEdits(values.get(key), before.data[key], after.data[key]))
  }
  return Object.fromEntries(values)
}

/** Load or syntax failure of a config file; the message never quotes file content. */
export class ConfigLoadError extends ConfigError {
  readonly code = 'CONFIG_LOAD_FAILED'
  readonly line?: number
  readonly column?: number
  constructor(readonly file: string, cause: unknown) {
    const { reason, line, column } = describeLoadFailure(cause, file)
    super(`Cannot load config ${file}${line === undefined ? '' : `:${line}:${column ?? 1}`}: ${reason}`, { cause })
    if (line !== undefined) this.line = line
    if (column !== undefined) this.column = column
  }
}

/**
 * Parser messages can quote source text (V8 JSON excerpts, YAML/TOML code frames), which may hold keys:
 * keep the first line only, without excerpts and paths.
 */
function describeLoadFailure(error: unknown, file: string): { reason: string; line?: number; column?: number } {
  const message = (error instanceof Error ? error.message : String(error)).replace(/, (?:\.\.\.)?".*? is not valid JSON/s, ' (not valid JSON)')
  const afterFile = message.includes(`${file}:`) ? message.slice(message.indexOf(`${file}:`) + file.length) : undefined
  const position = (afterFile === undefined ? undefined : /^:(\d+):(\d+)/.exec(afterFile))
    ?? [/\((\d+):(\d+)\)/, /line (\d+) column (\d+)/].map(pattern => pattern.exec(message)).find(match => match !== null)
  const firstLine = (message.split(file).join('').split('\n').find(line => line.trim() !== '') ?? '')
    .replace(/^\s*ParseError:\s*/, '').replace(/^[:\s]+|[:\s]+$/g, '')
  const name = error instanceof Error && !['Error', 'SyntaxError', 'ParseError'].includes(error.name) && !firstLine.startsWith(error.name) ? `${error.name}: ` : ''
  const reason = `${name}${firstLine}`.slice(0, 300) || 'unknown error'
  return position ? { reason, line: Number(position[1]), column: Number(position[2]) } : { reason }
}

// Arrays replace instead of concatenating.
const mergeReplacingArrays = createDefu((target, key, value) => {
  if (Array.isArray(value)) {
    target[key] = value
    return true
  }
})

export interface LoadConfigOptions {
  configFile?: string
  /** Deep-merged over the config files; arrays replace */
  overrides?: LexaflowConfigInput
  /** Defaults of an integration: under the config files, over the built-in defaults */
  defaults?: LexaflowConfigInput
  cwd?: string
  aiProvider?: string
  aiModel?: string
  requireAiProvider?: boolean
  onUnresolvedAiProvider?: (
    detections: ProviderDetection[],
    context: { configDir: string },
  ) => Promise<AiProvider | undefined>
}

const UNSUPPORTED_REPLACEMENT = 'import the shared settings and spread them in lexaflow.config.ts'

/** c12 rc files, `extends` and `$env` sections are not loaded; reject them instead of silently using defaults. */
function rejectUnsupportedKeys(config: unknown, file: string | undefined): void {
  const parsed = RecordSchema.safeParse(config)
  if (!parsed.success || file === undefined) return
  const key = Object.keys(parsed.data).find(name => name === 'extends' || (name.startsWith('$') && name !== '$schema'))
  if (key === undefined) return
  const kind = key === 'extends' ? 'extends is not loaded' : 'environment sections are not loaded'
  throw new ConfigLoadError(file, new Error(`"${key}" is not supported (${kind}); ${UNSUPPORTED_REPLACEMENT}`))
}

function rejectRcFiles(dirs: readonly string[]): void {
  for (const dir of new Set(dirs)) {
    const rc = existsSync(dir) ? readdirSync(dir).find(name => name.startsWith('.lexaflowrc')) : undefined
    if (rc !== undefined) throw new ConfigLoadError(join(dir, rc), new Error(`rc files are not loaded; ${UNSUPPORTED_REPLACEMENT}`))
  }
}

async function loadLocalConfig(dir: string): Promise<{ config: Record<string, unknown>; file?: string }> {
  let loaded
  try {
    loaded = await loadConfig({
      name: 'lexaflow',
      cwd: dir,
      configFile: LOCAL_CONFIG_NAME,
      rcFile: false,
      globalRc: false,
      packageJson: false,
      dotenv: false,
      envName: false,
      extend: false,
    })
  } catch (error) {
    const requested = resolve(dir, LOCAL_CONFIG_NAME)
    throw new ConfigLoadError(SUPPORTED_EXTENSIONS.map(extension => requested + extension).find(existsSync) ?? `${requested}.*`, error)
  }
  const file = loaded._configFile
  const parsed = RecordSchema.safeParse(loaded.config ?? {})
  if (!parsed.success) throw new ConfigError(`Invalid local config ${file ?? dir}: expected an object`)
  return { config: parsed.data, file }
}


function normalizeFileAi(ai: unknown, file: string | undefined): AiFileConfig | undefined {
  try {
    return normalizeAiFileConfig(resolveAiEnv(ai, DEFERRED_AI_KEYS))
  } catch (error) {
    if (error instanceof ConfigError && file !== undefined) throw new ConfigError(`${file}: ${error.message}`)
    throw error
  }
}

function stripApiKeys(ai: AiFileConfig): AiFileConfig {
  if (ai.providers === undefined) return ai
  const providers = Object.fromEntries(
    Object.entries(ai.providers).map(([name, { apiKey: _apiKey, ...settings }]) => [name, settings]),
  )
  return { ...ai, providers }
}

function unresolvedError(): ConfigError {
  return new ConfigError(
    'AI_PROVIDER_UNRESOLVED: no AI provider selected.\n'
    + '  Set one with --ai-provider <name>, LEXAFLOW_AI_PROVIDER, or ai.provider in lexaflow.config.local.json.\n'
    + '  Run "lexaflow provider" in a terminal to choose interactively.',
  )
}

async function resolveLoadedAi(
  adapter: unknown,
  ai: AiFileConfig | undefined,
  options: LoadConfigOptions,
  sources: AiProviderSelectionInput['sources'],
  configDir: string,
): Promise<AiFileConfig | AiConfig | undefined> {
  if (adapter !== 'ai') return ai === undefined ? undefined : stripApiKeys(ai)
  if (ai === undefined) return resolveLoadedAi(adapter, {}, options, sources, configDir)
  if (options.requireAiProvider === false) return stripApiKeys(ai)

  const input: AiProviderSelectionInput = { provider: options.aiProvider, model: options.aiModel, sources }
  const result = resolveAiProvider(ai, input)
  if (result.resolved) {
    logger.debug(`AI provider: ${result.selection.provider} (${result.selection.source})`)
    return result.config
  }

  if (options.onUnresolvedAiProvider === undefined) throw unresolvedError()
  const { detectAiProviders } = await import('../adapters/ai/detect.js')
  const detections = await detectAiProviders(ai, process.env, { cwd: configDir })
  const picked = await options.onUnresolvedAiProvider(detections, { configDir })
  if (picked === undefined) throw unresolvedError()
  const pickedResult = resolveAiProvider(ai, { ...input, provider: picked, providerSource: 'picker' })
  if (!pickedResult.resolved) throw unresolvedError()
  logger.debug(`AI provider: ${picked} (${pickedResult.selection.source})`)
  return pickedResult.config
}

async function loadConfigSources(options: Pick<LoadConfigOptions, 'configFile' | 'cwd' | 'overrides'>) {
  const cwd = options.cwd ?? process.cwd()

  const { config: rawShared, _configFile: sharedFile } = await loadConfig<Partial<LexaflowConfig>>({
    name: 'lexaflow',
    cwd,
    configFile: options.configFile,
    dotenv: true,
    // Only the shared and the local file count; rejectUnsupportedKeys and rejectRcFiles refuse the rest.
    rcFile: false,
    globalRc: false,
    packageJson: false,
    envName: false,
    extend: false,
  }).catch((error: unknown) => {
    const requested = resolve(cwd, options.configFile ?? 'lexaflow.config')
    const file = existsSync(requested) ? requested : SUPPORTED_EXTENSIONS.map(extension => requested + extension).find(existsSync) ?? requested
    throw new ConfigLoadError(file, error)
  })

  const sharedDir = sharedFile !== undefined
    ? dirname(sharedFile)
    : options.configFile !== undefined ? dirname(resolve(cwd, options.configFile)) : cwd
  const rawLocal = await loadLocalConfig(sharedDir)
  rejectRcFiles([cwd, sharedDir])
  rejectUnsupportedKeys(rawShared, sharedFile)
  rejectUnsupportedKeys(rawLocal.config, rawLocal.file)
  const shared = inspectConfigKeys(rawShared, sharedFile)
  const local = { ...inspectConfigKeys(rawLocal.config, rawLocal.file), file: rawLocal.file }
  const overrides = inspectConfigKeys(options.overrides)
  const fileConfig = shared.config

  const sharedAi = normalizeFileAi(fileConfig?.ai, sharedFile)
  const localAi = normalizeFileAi(local.config.ai, local.file)
  const overridesAi = normalizeFileAi(overrides.config?.ai, undefined)
  const mergedAi = sharedAi === undefined && localAi === undefined && overridesAi === undefined
    ? undefined
    : normalizeAiFileConfig(mergeReplacingArrays({}, overridesAi, localAi, sharedAi))

  return { fileConfig, sharedFile, local, sharedDir, sharedAi, localAi, mergedAi, overrides: overrides.config, configWarnings: [...shared.warnings, ...local.warnings, ...overrides.warnings] }
}

export interface AiProviderStatus {
  configDir: string
  selection: ProviderSelection | null
  selectionError?: string
  detections: ProviderDetection[]
}

export async function loadAiProviderStatus(
  options: Pick<LoadConfigOptions, 'configFile' | 'cwd'> = {},
): Promise<AiProviderStatus> {
  const { sharedDir, sharedAi, localAi, mergedAi } = await loadConfigSources(options)
  const { detectAiProviders } = await import('../adapters/ai/detect.js')
  const detections = await detectAiProviders(mergedAi, process.env, { cwd: sharedDir })
  try {
    const selection = selectAiProvider(mergedAi ?? {}, { sources: { local: localAi, shared: sharedAi } })
    return { configDir: sharedDir, selection: selection ?? null, detections }
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error
    return { configDir: sharedDir, selection: null, selectionError: error.message, detections }
  }
}

export interface LoadedLexaflowConfig {
  config: LexaflowConfig
  cwd: string
  configFiles: string[]
  configWarnings?: ValidationIssue[]
  createAdapter?: (config?: LexaflowConfig) => Promise<import('../types/adapter.js').TranslationAdapter>
  estimateConfig?: (config?: LexaflowConfig) => ReturnType<typeof resolveAiEstimateConfig>
}

export async function loadLexaflowConfig(options: LoadConfigOptions = {}): Promise<LexaflowConfig> {
  return (await loadLexaflowConfigWithSources(options)).config
}

export async function loadLexaflowConfigWithSources(options: LoadConfigOptions = {}): Promise<LoadedLexaflowConfig> {
  const cwd = resolve(options.cwd ?? process.cwd())
  options = { ...options, cwd }
  const { fileConfig, sharedFile, local, sharedDir, sharedAi, localAi, mergedAi, overrides, configWarnings } = await loadConfigSources(options)

  const adapter = defaultAdapter({
    adapter: overrides?.adapter ?? local.config.adapter ?? fileConfig?.adapter,
    ai: mergedAi,
    deepl: overrides?.deepl ?? local.config.deepl ?? fileConfig?.deepl,
  })
  const { ai: _ai, deepl, ...rest } = {
    ...mergeReplacingArrays({}, overrides ?? {}, local.config, fileConfig ?? {}, options.defaults ?? {}, buildConfigDefaults()),
    ...(adapter && { adapter }),
  }
  const resolvedBase = resolveEnvVars(rest)
  // Unused deepl sections keep their env references, so a missing DeepL key does not block other adapters.
  const resolvedRest = deepl === undefined
    ? resolvedBase
    : { ...resolvedBase, deepl: (options.requireAiProvider === false ? deferDeeplKey : resolveDeeplEnv)(resolvedBase.adapter, deepl) }
  const ai = await resolveLoadedAi(resolvedRest.adapter, mergedAi, options, { local: localAi, shared: sharedAi }, sharedDir)

  const overriddenKeys = new Set(Object.keys(options.overrides ?? {}))
  const formatPath = (path: readonly PropertyKey[]): string => {
    const joined = path.map(String).join('.')
    const [key] = path
    const fromLocal = local.file !== undefined && typeof key === 'string'
      && Object.hasOwn(local.config, key) && !overriddenKeys.has(key)
    return fromLocal ? `${joined} (${local.file})` : joined
  }

  const config = parseEnvResolvedConfig({ ...resolvedRest, ...(ai !== undefined && { ai }) }, formatPath, {
    aiProviderSelected: resolvedRest.adapter === 'ai' && options.requireAiProvider !== false,
    deeplKeyDeferred: options.requireAiProvider === false,
  })
  if (typeof config.adapter === 'string' && config.adapter !== 'ai' && config.adapter !== 'deepl') {
    throw new ConfigError(`Invalid lexaflow config:\n  - ${formatPath(['adapter'])}: expected ai, deepl or a custom adapter object`)
  }
  const initialAi = structuredClone(config.ai)
  const initialDeeplKey = config.deepl?.apiKey
  const currentAi = (current: LexaflowConfig) => normalizeAiFileConfig(applyConfigEdits(mergedAi, initialAi, current.ai))
  const loaded: LoadedLexaflowConfig = {
    config, cwd,
    configWarnings,
    configFiles: [sharedFile, local.file].filter((file): file is string => file !== undefined).map(file => resolve(cwd, file)),
    estimateConfig: (current = config) => resolveAiEstimateConfig(currentAi(current) ?? {}, { provider: options.aiProvider, model: options.aiModel, sources: { local: localAi, shared: sharedAi } }),
    createAdapter: async (current = config) => {
      const { resolveAdapter } = await import('../adapters/registry.js')
      const selectedAi = await resolveLoadedAi(current.adapter, currentAi(current), { ...options, requireAiProvider: true }, { local: localAi, shared: sharedAi }, sharedDir)
      const deepl = current.deepl !== undefined && current.adapter === 'deepl'
        && (isDeeplKeyDeferred(current) || current.deepl.apiKey !== initialDeeplKey) ? resolveDeferredDeeplKey(current.deepl) : current.deepl
      const selected = parseEnvResolvedConfig({ ...current, ...(deepl === undefined ? {} : { deepl }), ...(selectedAi === undefined ? {} : { ai: selectedAi }) }, formatPath, { aiProviderSelected: current.adapter === 'ai', deeplKeyDeferred: false })
      return resolveAdapter(selected.adapter, selected)
    },
  }
  loadedConfigs.set(config, loaded)
  for (const field of provenanceFields) {
    const value: unknown = Reflect.get(config, field)
    if (typeof value === 'object' && value !== null) loadedConfigs.set(value, loaded)
  }
  return loaded
}

/**
 * Detect framework from package.json dependencies.
 */
export function detectFramework(cwd: string): 'vue-i18n' | 'i18next' | 'nuxt-i18n' | undefined {
  try {
    const pkgPath = resolve(cwd, 'package.json')
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'))
    const allDeps = { ...pkg.dependencies, ...pkg.devDependencies }

    if (allDeps['@nuxtjs/i18n'] || allDeps['nuxt-i18n']) return 'nuxt-i18n'
    if (allDeps['vue-i18n']) return 'vue-i18n'
    if (allDeps['i18next']) return 'i18next'
  } catch {
    // no package.json or parse error
  }
  return undefined
}
