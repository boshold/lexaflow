import { describe, expect, it } from 'vitest'
import { AiConfigSchema, LexaflowConfigSchema } from '../../../src/config/schema.js'
import { DEFAULT_AI, DEFAULT_OUTPUT_FORMAT, buildDefaultConfig, defaultAdapter } from '../../../src/config/defaults.js'

describe('config defaults', () => {
  it('buildDefaultConfig matches the schema defaults', () => {
    const fromSchema = LexaflowConfigSchema.parse({ targetLocales: [], sourceFiles: [], outputFormat: DEFAULT_OUTPUT_FORMAT })
    expect(buildDefaultConfig()).toEqual(fromSchema)
    expect(LexaflowConfigSchema.parse(buildDefaultConfig())).toEqual(fromSchema)
  })

  it('DEFAULT_AI matches the ai schema defaults', () => {
    const { provider: _provider, ...fromSchema } = AiConfigSchema.parse({ provider: 'anthropic' })
    expect(DEFAULT_AI).toEqual(fromSchema)
  })

  it('defaults the adapter to ai only for a lone ai section', () => {
    expect(defaultAdapter({ ai: {} })).toBe('ai')
    expect(defaultAdapter({})).toBe('deepl')
    expect(defaultAdapter({ ai: {}, deepl: {} })).toBe('deepl')
    expect(defaultAdapter({ adapter: 'ai' })).toBeUndefined()
  })
})
