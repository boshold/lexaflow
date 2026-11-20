import { z } from 'zod'
import type { UsageObservation } from '../usage.js'

export type AgentErrorKind =
  | 'sdk-missing'
  | 'cli-missing'
  | 'auth'
  | 'model'
  | 'plan-limit'
  | 'transient'
  | 'invalid-output'
  | 'tool-use'
  /** The platform cannot run the provider (Windows) */
  | 'unsupported'

export class AgentError extends Error {
  readonly resetAt?: number
  readonly observations?: readonly UsageObservation[]

  constructor(
    readonly kind: AgentErrorKind,
    message: string,
    options: { resetAt?: number; cause?: unknown; observations?: readonly UsageObservation[] } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'AgentError'
    if (options.resetAt !== undefined) this.resetAt = options.resetAt
    if (options.observations !== undefined) this.observations = options.observations
  }
}

const ModuleNotFoundSchema = z.object({
  code: z.enum(['ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND']),
  message: z.string(),
})

export function isModuleNotFound(error: unknown, specifier: string): boolean {
  const parsed = ModuleNotFoundSchema.safeParse(error)
  return parsed.success && parsed.data.message.includes(specifier)
}
