import type { LexaflowConfig } from '../types/config.js'
import { ConfigError } from '../core/errors.js'
import { resolveEnvVars } from '../utils/env.js'
import { LexaflowConfigSchema } from './schema.js'

const RESOLVED_CONFIG = Symbol('resolvedConfig')

function isResolvedConfig(input: unknown): boolean {
  return typeof input === 'object'
    && input !== null
    && RESOLVED_CONFIG in input
    && input[RESOLVED_CONFIG] === true
}

export function resolveConfig(input: unknown): LexaflowConfig {
  const resolved = isResolvedConfig(input) ? input : resolveEnvVars(input)
  const result = LexaflowConfigSchema.safeParse(resolved)

  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
      .join('\n')
    throw new ConfigError(`Invalid lexaflow config:\n${issues}`)
  }

  Object.defineProperty(result.data, RESOLVED_CONFIG, {
    value: true,
    enumerable: true,
  })
  return result.data
}
