/**
 * Resolve $ENV_VAR references in config values.
 * Strings starting with $ are treated as environment variable references.
 */
export function resolveEnvVars<T>(obj: T): T {
  if (typeof obj === 'string') {
    if (obj.startsWith('$') && obj.length > 1) {
      const envName = obj.slice(1)
      const value = process.env[envName]
      if (value === undefined) {
        throw new Error(
          `Environment variable "${envName}" is not set. ` +
          `Referenced as "${obj}" in config. ` +
          `Set it in your environment or .env file.`,
        )
      }
      return value as T
    }
    return obj
  }

  if (Array.isArray(obj)) {
    return obj.map((item) => resolveEnvVars(item)) as T
  }

  if (obj !== null && typeof obj === 'object') {
    const result: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(obj)) {
      result[key] = resolveEnvVars(value)
    }
    return result as T
  }

  return obj
}
