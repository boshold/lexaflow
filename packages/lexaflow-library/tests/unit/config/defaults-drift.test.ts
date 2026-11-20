import { describe, expect, it } from 'vitest'
import { AiConfigSchema, LexaflowConfigSchema } from '../../../src/config/schema.js'
import { DEFAULT_AI, DEFAULT_OUTPUT_FORMAT, buildDefaultConfig } from '../../../src/config/defaults.js'

describe('config defaults', () => {
  it('buildDefaultConfig matches the schema defaults', () => {
    const fromSchema = LexaflowConfigSchema.parse({ targetLocales: [], sourceFiles: [], outputFormat: DEFAULT_OUTPUT_FORMAT })
    expect(fromSchema).toMatchObject(buildDefaultConfig())
    expect(LexaflowConfigSchema.parse(buildDefaultConfig())).toEqual(fromSchema)
  })

  it('DEFAULT_AI matches the ai schema defaults', () => {
    const { provider: _provider, ...fromSchema } = AiConfigSchema.parse({ provider: 'anthropic' })
    expect(DEFAULT_AI).toEqual(fromSchema)
  })
})
