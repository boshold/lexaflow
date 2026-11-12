import { ConfigError } from '../core/errors.js'

export const ENV_REFERENCE = /^\$([A-Za-z_][A-Za-z0-9_]*)$/

function isPlainObject(value: object): boolean {
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function isCustomAdapter(value: object): boolean {
  return typeof Reflect.get(value, 'translateBatch') === 'function'
    && typeof Reflect.get(value, 'checkStatus') === 'function'
    && typeof Reflect.get(value, 'validateConfig') === 'function'
}

export function resolveEnvVars<T>(
  obj: T,
  path: readonly (string | number)[] = [],
  env: NodeJS.ProcessEnv = process.env,
): T {
  if (typeof obj === 'string') {
    if (obj.startsWith('$$')) return obj.slice(1) as T

    const match = ENV_REFERENCE.exec(obj)
    if (match) {
      const envName = match[1]!
      const value = env[envName]
      if (value === undefined) {
        const configPath = path.length > 0 ? path.join('.') : '<root>'
        throw new ConfigError(
          `Invalid lexaflow config:\n  - ${configPath}: environment variable "${envName}" is not set`,
        )
      }
      return value as T
    }
    return obj
  }

  if (Array.isArray(obj)) {
    return obj.map((item, index) => resolveEnvVars(item, [...path, index], env)) as T
  }

  if (obj !== null && typeof obj === 'object') {
    if (!isPlainObject(obj) || isCustomAdapter(obj)) return obj

    const result: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(obj)) {
      result[key] = resolveEnvVars(value, [...path, key], env)
    }
    return result as T
  }

  return obj
}
