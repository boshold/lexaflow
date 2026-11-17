import type { LexaflowConfig } from '../types/config.js'
import { ConfigError } from '../core/errors.js'
import { z } from 'zod'
import { resolveEnvVars } from '../utils/env.js'
import { LexaflowConfigSchema } from './schema.js'

const RecordSchema = z.record(z.string(), z.unknown())

const RESOLVED_CONFIG = Symbol('resolvedConfig')
const AI_PROVIDER_SELECTED = Symbol('aiProviderSelected')
const DEEPL_KEY_DEFERRED = Symbol('deeplKeyDeferred')

function hasMarker(input: unknown, marker: symbol): boolean {
  return typeof input === 'object'
    && input !== null
    && Object.getOwnPropertyDescriptor(input, marker)?.value === true
}

function isResolvedConfig(input: unknown): boolean {
  return hasMarker(input, RESOLVED_CONFIG)
}

/** True when `config.ai` is already a flat config for the provider the loader selected. */
export function isAiProviderSelected(config: LexaflowConfig): boolean {
  return hasMarker(config, AI_PROVIDER_SELECTED)
}

export type IssuePathFormatter = (path: readonly PropertyKey[]) => string

function defaultPathFormatter(path: readonly PropertyKey[]): string {
  return path.map(String).join('.')
}

function parseConfig(
  input: unknown,
  formatPath: IssuePathFormatter = defaultPathFormatter,
  aiProviderSelected = hasMarker(input, AI_PROVIDER_SELECTED),
  deeplKeyDeferred = hasMarker(input, DEEPL_KEY_DEFERRED),
): LexaflowConfig {
  const result = LexaflowConfigSchema.safeParse(input)

  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `  - ${formatPath(issue.path)}: ${issue.message}`)
      .join('\n')
    throw new ConfigError(`Invalid lexaflow config:\n${issues}`)
  }

  Object.defineProperty(result.data, RESOLVED_CONFIG, { value: true, enumerable: true })
  if (aiProviderSelected) Object.defineProperty(result.data, AI_PROVIDER_SELECTED, { value: true, enumerable: true })
  if (deeplKeyDeferred) Object.defineProperty(result.data, DEEPL_KEY_DEFERRED, { value: true, enumerable: true })
  return result.data
}

/** Resolves `$ENV` references in an unused `deepl` section only when the adapter is `deepl`. */
export function resolveDeeplEnv(adapter: unknown, deepl: unknown): unknown {
  return adapter === undefined || adapter === 'deepl' ? resolveEnvVars(deepl, ['deepl']) : deepl
}

export function deferDeeplKey(adapter: unknown, deepl: unknown): unknown {
  if (adapter !== undefined && adapter !== 'deepl') return deepl
  const parsed = RecordSchema.safeParse(deepl)
  if (!parsed.success) return deepl
  const { apiKey, ...settings } = parsed.data
  return { ...resolveEnvVars(settings, ['deepl']), ...(apiKey === undefined ? {} : { apiKey }) }
}

export function resolveDeferredDeeplKey(deepl: NonNullable<LexaflowConfig['deepl']>): NonNullable<LexaflowConfig['deepl']> {
  return { ...deepl, ...resolveEnvVars({ apiKey: deepl.apiKey }, ['deepl']) }
}

/** Resolves `$ENV` references in `ai`, except for the keys listed, which provider selection resolves later. */
export function resolveAiEnv(ai: unknown, deferredKeys: ReadonlySet<string>): unknown {
  const parsed = RecordSchema.safeParse(ai)
  if (!parsed.success) return ai
  return Object.fromEntries(Object.entries(parsed.data).map(([key, value]) => [
    key,
    deferredKeys.has(key) ? value : resolveEnvVars(value, ['ai', key]),
  ]))
}

/** `ai` keys that provider selection resolves later, and only for the selected provider. */
export const DEFERRED_AI_KEYS: ReadonlySet<string> = new Set(['providers', 'model', 'reviewModel', 'apiKey', 'tier'])

function resolveInputEnv(input: unknown, deferKey = false): unknown {
  const parsed = RecordSchema.safeParse(input)
  if (!parsed.success) return resolveEnvVars(input)
  const { ai, deepl, ...rest } = parsed.data
  const resolved = resolveEnvVars(rest)
  return {
    ...resolved,
    ...(deepl !== undefined && { deepl: (deferKey ? deferDeeplKey : resolveDeeplEnv)(resolved.adapter, deepl) }),
    ...(ai !== undefined && { ai: resolveAiEnv(ai, DEFERRED_AI_KEYS) }),
  }
}

export function isDeeplKeyDeferred(config: LexaflowConfig): boolean {
  return hasMarker(config, DEEPL_KEY_DEFERRED)
}

export function resolveEngineConfig(input: unknown): LexaflowConfig {
  if (isResolvedConfig(input)) {
    return parseConfig(input)
  }
  const config = parseConfig(resolveInputEnv(input, true))
  Object.defineProperty(config, DEEPL_KEY_DEFERRED, { value: true, enumerable: true })
  return config
}

export function resolveConfig(input: unknown): LexaflowConfig {
  return parseConfig(isResolvedConfig(input) ? input : resolveInputEnv(input))
}

/** For input whose env references were already resolved; marks the result so later parses skip env resolution. */
export function parseEnvResolvedConfig(
  input: unknown,
  formatPath?: IssuePathFormatter,
  options: { aiProviderSelected?: boolean; deeplKeyDeferred?: boolean } = {},
): LexaflowConfig {
  return parseConfig(input, formatPath, options.aiProviderSelected ?? false, options.deeplKeyDeferred)
}
