import type { AdapterConfig, LexaflowConfig } from '../types/config.js'
import { ConfigError } from '../core/errors.js'
import { z } from 'zod'
import { resolveEnvVars } from '../utils/env.js'
import { DeepLConfigSchema, LexaflowConfigSchema } from './schema.js'

const RecordSchema = z.record(z.string(), z.unknown())

const RESOLVED_CONFIG = Symbol('resolvedConfig')
const AI_PROVIDER_SELECTED = Symbol('aiProviderSelected')
const DEEPL_KEY_DEFERRED = Symbol('deeplKeyDeferred')
// Opaque tokens survive config spreads without exposing key snapshots.
const DEEPL_KEY_EVIDENCE = Symbol('deeplKeyEvidence')
const deeplKeyEvidence = new WeakMap<object, { key: string | undefined; deferred: boolean }>()
const DeepLKeySchema = z.object({ deepl: DeepLConfigSchema.pick({ apiKey: true }).partial().optional() })

function hasMarker(input: unknown, marker: symbol): boolean {
  return typeof input === 'object'
    && input !== null
    && Object.getOwnPropertyDescriptor(input, marker)?.value === true
}

function deferredDeeplKey(input: unknown): boolean {
  if (typeof input === 'object' && input !== null) {
    const token: unknown = Object.getOwnPropertyDescriptor(input, DEEPL_KEY_EVIDENCE)?.value
    const evidence = typeof token === 'object' && token !== null ? deeplKeyEvidence.get(token) : undefined
    const current = DeepLKeySchema.safeParse(input)
    if (evidence !== undefined && current.success) {
      return current.data.deepl?.apiKey === evidence.key ? evidence.deferred : true
    }
  }
  return hasMarker(input, DEEPL_KEY_DEFERRED)
}

function isResolvedConfig(input: unknown): boolean {
  return hasMarker(input, RESOLVED_CONFIG)
}

/** True when `config.ai` is already a flat config for the provider the loader selected. */
export function isAiProviderSelected(config: AdapterConfig): boolean {
  return hasMarker(config, AI_PROVIDER_SELECTED)
}

export type IssuePathFormatter = (path: readonly PropertyKey[]) => string

function defaultPathFormatter(path: readonly PropertyKey[]): string {
  return path.map(String).join('.')
}

/** Zod issues as one ConfigError naming each field path; never quotes the values. */
export function configIssuesError(issues: readonly z.core.$ZodIssue[], formatPath: IssuePathFormatter = defaultPathFormatter): ConfigError {
  return new ConfigError(`Invalid lexaflow config:\n${issues.map(issue => `  - ${formatPath(issue.path)}: ${issue.message}`).join('\n')}`)
}

function parseConfig(
  input: unknown,
  formatPath: IssuePathFormatter = defaultPathFormatter,
  aiProviderSelected = hasMarker(input, AI_PROVIDER_SELECTED),
  deeplKeyDeferred = deferredDeeplKey(input),
): LexaflowConfig {
  const result = LexaflowConfigSchema.safeParse(input)

  if (!result.success) throw configIssuesError(result.error.issues, formatPath)

  Object.defineProperty(result.data, RESOLVED_CONFIG, { value: true, enumerable: true })
  if (aiProviderSelected) Object.defineProperty(result.data, AI_PROVIDER_SELECTED, { value: true, enumerable: true })
  if (deeplKeyDeferred) Object.defineProperty(result.data, DEEPL_KEY_DEFERRED, { value: true, enumerable: true })
  const token = {}
  deeplKeyEvidence.set(token, { key: result.data.deepl?.apiKey, deferred: deeplKeyDeferred })
  Object.defineProperty(result.data, DEEPL_KEY_EVIDENCE, { value: token, enumerable: true })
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

export function isDeeplKeyDeferred(config: AdapterConfig): boolean {
  return deferredDeeplKey(config)
}

export function resolveEngineConfig(input: unknown): LexaflowConfig {
  if (isResolvedConfig(input)) {
    return parseConfig(input)
  }
  return parseConfig(resolveInputEnv(input, true), undefined, undefined, true)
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
