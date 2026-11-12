import { AiFileConfigSchema } from '../adapters/ai/schema.js'
import { ConfigError } from '../core/errors.js'
import type { AiFileConfig, AiProviderSettings } from '../types/config.js'

const SHORTHAND_FIELDS = ['model', 'reviewModel', 'apiKey', 'tier'] as const

export function normalizeAiFileConfig(ai: unknown): AiFileConfig | undefined {
  if (ai === undefined) return undefined

  const result = AiFileConfigSchema.safeParse(ai)
  if (!result.success) {
    const issues = result.error.issues
      .map(issue => `  - ${['ai', ...issue.path].join('.')}: ${issue.message}`)
      .join('\n')
    throw new ConfigError(`Invalid lexaflow config:\n${issues}`)
  }

  const { model, reviewModel, apiKey, tier, ...rest } = result.data
  const shorthand: AiProviderSettings = {
    ...(model !== undefined && { model }),
    ...(reviewModel !== undefined && { reviewModel }),
    ...(apiKey !== undefined && { apiKey }),
    ...(tier !== undefined && { tier }),
  }
  const shorthandFields = SHORTHAND_FIELDS.filter(field => shorthand[field] !== undefined)
  if (shorthandFields.length === 0) return rest

  if (rest.provider === undefined) {
    throw new ConfigError(
      `Invalid lexaflow config:\n  - ai: ${shorthandFields.map(field => `"ai.${field}"`).join(', ')} requires "ai.provider" in the same file; use ai.providers.<name> instead`,
    )
  }

  return {
    ...rest,
    providers: {
      ...rest.providers,
      [rest.provider]: { ...shorthand, ...rest.providers?.[rest.provider] },
    },
  }
}
