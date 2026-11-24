import type { TranslationAdapter } from '../types/adapter.js'
import { ConfigError } from '../core/errors.js'

export const ENV_REFERENCE = /^\$([A-Za-z_][A-Za-z0-9_]*)$/

function isPlainObject(value: object): boolean {
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

export function isCustomAdapter(value: unknown): value is TranslationAdapter {
  return typeof value === 'object' && value !== null && typeof Reflect.get(value, 'name') === 'string'
    && typeof Reflect.get(value, 'translateBatch') === 'function'
    && typeof Reflect.get(value, 'checkStatus') === 'function'
    && typeof Reflect.get(value, 'validateConfig') === 'function'
}

export function resolveEnvVars<T>(
  obj: T,
  path: readonly (string | number)[] = [],
  env: NodeJS.ProcessEnv = process.env,
): T {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- generic deep map: strings stay strings, TS cannot express it
  return resolveEnvValue(obj, path, env) as T
}

function resolveEnvValue(value: unknown, path: readonly (string | number)[], env: NodeJS.ProcessEnv): unknown {
  if (typeof value === 'string') {
    if (value.startsWith('$$')) return value.slice(1)

    const match = ENV_REFERENCE.exec(value)
    if (match) {
      const envName = match[1]!
      const resolved = env[envName]
      if (resolved === undefined) {
        const configPath = path.length > 0 ? path.join('.') : '<root>'
        throw new ConfigError(
          `Invalid lexaflow config:\n  - ${configPath}: environment variable "${envName}" is not set`,
        )
      }
      return resolved
    }
    return value
  }

  if (Array.isArray(value)) {
    return value.map((item, index) => resolveEnvValue(item, [...path, index], env))
  }

  if (value !== null && typeof value === 'object') {
    if (!isPlainObject(value) || isCustomAdapter(value)) return value

    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      key, resolveEnvValue(item, [...path, key], env),
    ]))
  }

  return value
}
