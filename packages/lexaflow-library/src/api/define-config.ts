import type { z } from 'zod'
import type { LexaflowConfigSchema } from '../config/schema.js'

/** Config file input: every top-level field optional, nested fields optional where they have a default. */
export type LexaflowConfigInput = Partial<z.input<typeof LexaflowConfigSchema>>

export function defineConfig(config: LexaflowConfigInput): LexaflowConfigInput {
  return config
}
