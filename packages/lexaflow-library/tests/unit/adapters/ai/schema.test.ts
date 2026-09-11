import { describe, expect, it } from 'vitest'
import { AiConfigSchema } from '../../../../src/adapters/ai/schema.js'

describe('AiConfigSchema', () => {
  it('applies all defaults', () => {
    expect(AiConfigSchema.parse({ provider: 'google', apiKey: 'secret' })).toEqual({
      provider: 'google',
      apiKey: 'secret',
      tier: 'free',
      reasoning: 'none',
      review: true,
      reviewReasoning: 'low',
      temperature: 0.2,
      formality: 'prefer_more',
      formalityPerLocale: {},
      glossary: {},
      customInstructions: [],
      includeKeyContext: true,
      batchSize: 40,
    })
  })

  it.each([0, 101, 1.5])('rejects invalid batch size %s', (batchSize) => {
    expect(() => AiConfigSchema.parse({ provider: 'google', apiKey: 'secret', batchSize })).toThrow()
  })

  it.each([0, -1, 1.5])('rejects invalid rate limits %s', (rpm) => {
    expect(() => AiConfigSchema.parse({ provider: 'mistral', apiKey: 'secret', rateLimit: { rpm } })).toThrow()
  })

  it('rejects unsupported providers and empty keys', () => {
    expect(() => AiConfigSchema.parse({ provider: 'openai', apiKey: 'secret' })).toThrow(/google.*mistral/)
    expect(() => AiConfigSchema.parse({ provider: 'google', apiKey: '' })).toThrow()
  })
})
