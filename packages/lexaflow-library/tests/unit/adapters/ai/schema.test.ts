import { describe, expect, it } from 'vitest'
import { AiConfigSchema, AiFileConfigSchema, AiProviderSettingsSchema } from '../../../../src/adapters/ai/schema.js'

describe('AiConfigSchema', () => {
  it('accepts a request timeout between 1 s and 1 h', () => {
    expect(AiConfigSchema.parse({ provider: 'google', requestTimeoutMs: 60_000 }).requestTimeoutMs).toBe(60_000)
    expect(AiFileConfigSchema.parse({ requestTimeoutMs: 60_000 }).requestTimeoutMs).toBe(60_000)
    expect(AiConfigSchema.safeParse({ provider: 'google', requestTimeoutMs: 10 }).success).toBe(false)
  })

  it('accepts review true, false and flagged', () => {
    for (const review of [true, false, 'flagged'] as const) {
      expect(AiConfigSchema.parse({ provider: 'google', apiKey: 'secret', review }).review).toBe(review)
      expect(AiFileConfigSchema.parse({ review }).review).toBe(review)
    }
    expect(AiConfigSchema.safeParse({ provider: 'google', apiKey: 'secret', review: 'all' }).success).toBe(false)
  })

  it('applies all defaults', () => {
    expect(AiConfigSchema.parse({ provider: 'google', apiKey: 'secret' })).toEqual({
      provider: 'google',
      apiKey: 'secret',
      reasoning: 'none',
      review: true,
      reviewReasoning: 'low',
      temperature: 0.2,
      formality: 'prefer_more',
      formalityPerLocale: {},
      glossary: {},
      termNotes: {},
      customInstructions: [],
      includeKeyContext: true,
      batchSize: 40,
      echoThreshold: 0.8,
      adaptiveBatch: true,
      promptCache: true,
    })
  })

  it.each([0, 101, 1.5])('rejects invalid batch size %s', (batchSize) => {
    expect(() => AiConfigSchema.parse({ provider: 'google', apiKey: 'secret', batchSize })).toThrow()
  })

  it('accepts term notes up to 200 characters and rejects longer or empty notes', () => {
    const parse = (termNotes: unknown) => AiConfigSchema.safeParse({ provider: 'google', apiKey: 'secret', termNotes })
    expect(parse({ Mouse: 'the pointing device, never the animal' }).data?.termNotes).toEqual({ Mouse: { note: 'the pointing device, never the animal' } })
    expect(parse({ Mouse: 'x'.repeat(200) }).success).toBe(true)
    const long = parse({ Mouse: 'x'.repeat(201) })
    expect(long.error?.issues[0]?.message).toBe('note must have at most 200 characters')
    expect(long.error?.issues[0]?.path).toEqual(['termNotes', 'Mouse', 'note'])
    expect(parse({ Mouse: ' ' }).success).toBe(false)
    expect(parse({ ' ': 'a note' }).error?.issues.map(issue => issue.message)).toContain('term (the key of an ai.termNotes entry) must not be empty')
    expect(AiFileConfigSchema.safeParse({ termNotes: { Mouse: 'x'.repeat(201) } }).success).toBe(false)
  })

  it('accepts term notes with forms and rejects misplaced * and too many forms', () => {
    const parse = (forms: unknown) => AiConfigSchema.safeParse({ provider: 'google', apiKey: 'secret', termNotes: { Schloss: { note: 'a lock', forms } } })
    const messages = (forms: unknown): string[] => parse(forms).error?.issues.map(issue => issue.message) ?? []
    expect(parse(['Schlösser', '*schloss', 'Schloss*']).data?.termNotes).toEqual({ Schloss: { note: 'a lock', forms: ['Schlösser', '*schloss', 'Schloss*'] } })
    expect(AiConfigSchema.parse({ provider: 'google', apiKey: 'secret', termNotes: { Schloss: { note: 'a lock' } } }).termNotes).toEqual({ Schloss: { note: 'a lock' } })
    for (const form of ['*', '**', 'Sch*loss', '*schloss*']) expect(messages([form])).toEqual(['form may have one * only, at its start or its end'])
    expect(messages(['*door lock'])).toEqual(['form with * must be one word'])
    expect(messages([' '])).toEqual(['form must not be empty'])
    expect(messages(Array.from({ length: 21 }, (_, index) => `Form${index}`))).toEqual(['at most 20 forms per term'])
    expect(parse(Array.from({ length: 20 }, (_, index) => `Form${index}`)).success).toBe(true)
    expect(AiConfigSchema.safeParse({ provider: 'google', apiKey: 'secret', termNotes: { Schloss: { note: 'a lock', other: 1 } } }).success).toBe(false)
  })

  it('accepts echoThreshold from 0 to 1', () => {
    for (const echoThreshold of [0, 0.5, 1]) {
      expect(AiConfigSchema.parse({ provider: 'google', apiKey: 'secret', echoThreshold }).echoThreshold).toBe(echoThreshold)
      expect(AiFileConfigSchema.parse({ echoThreshold }).echoThreshold).toBe(echoThreshold)
    }
    for (const echoThreshold of [-0.1, 1.1]) {
      expect(AiConfigSchema.safeParse({ provider: 'google', apiKey: 'secret', echoThreshold }).success).toBe(false)
    }
  })

  it.each([0, -1, 1.5])('rejects invalid rate limits %s', (rpm) => {
    expect(() => AiConfigSchema.parse({ provider: 'mistral', apiKey: 'secret', rateLimit: { rpm } })).toThrow()
  })

  it('rejects unsupported providers and empty keys', () => {
    expect(() => AiConfigSchema.parse({ provider: 'cohere', apiKey: 'secret' })).toThrow(/google.*mistral.*anthropic.*openai/)
    expect(() => AiConfigSchema.parse({ provider: 'google', apiKey: '' })).toThrow()
  })

  it('keeps provider required and makes apiKey optional', () => {
    expect(AiConfigSchema.parse({ provider: 'anthropic' })).not.toHaveProperty('apiKey')
    expect(() => AiConfigSchema.parse({ apiKey: 'secret' })).toThrow()
  })
})

describe('AiProviderSettingsSchema', () => {
  it('accepts all per-provider fields', () => {
    const settings = {
      model: 'm',
      reviewModel: 'r',
      apiKey: '$KEY',
      tier: 'paid',
      reasoning: 'low',
      reviewReasoning: 'medium',
      rateLimit: { rpm: 10, tpm: 1000, rpd: 100 },
      batchSize: 20,
    }
    expect(AiProviderSettingsSchema.parse(settings)).toEqual(settings)
    expect(AiProviderSettingsSchema.parse({})).toEqual({})
  })

  it.each([
    { batchSize: 0 },
    { batchSize: 101 },
    { tier: 'enterprise' },
    { reasoning: 'max' },
    { rateLimit: { rpm: 0 } },
  ])('rejects invalid settings %o', (settings) => {
    expect(() => AiProviderSettingsSchema.parse(settings)).toThrow()
  })
})

describe('AiFileConfigSchema', () => {
  it('accepts an empty ai section without applying defaults', () => {
    expect(AiFileConfigSchema.parse({})).toEqual({})
  })

  it('accepts provider, shorthand and providers for all six names', () => {
    const config = {
      provider: 'codex',
      apiKey: '$GOOGLE_AI_TOKEN',
      model: 'gemini-x',
      providers: {
        'google': { model: 'gemini-y', tier: 'paid' },
        'mistral': {},
        'anthropic': { apiKey: '$ANTHROPIC_API_KEY' },
        'openai': { batchSize: 10 },
        'claude-code': { reasoning: 'low' },
        'codex': { batchSize: 80 },
      },
    }
    expect(AiFileConfigSchema.parse(config)).toEqual(config)
  })

  it('rejects unknown provider keys and lists the valid names', () => {
    const result = AiFileConfigSchema.safeParse({ providers: { cohere: {} } })
    expect(result.success).toBe(false)
    expect(result.error?.issues[0]?.path).toEqual(['providers'])
    expect(result.error?.issues[0]?.message).toBe(
      'Unknown provider "cohere". Valid providers: google, mistral, anthropic, openai, claude-code, codex',
    )
  })

  it('rejects an unknown provider name', () => {
    expect(() => AiFileConfigSchema.parse({ provider: 'cohere' })).toThrow(/claude-code.*codex/)
  })

  it('passes a flat resolved config unchanged', () => {
    const resolved = AiConfigSchema.parse({
      provider: 'google',
      apiKey: 'secret',
      model: 'gemini-x',
      reviewModel: 'gemini-y',
      tier: 'paid',
      rateLimit: { rpm: 5 },
    })
    expect(AiFileConfigSchema.parse(resolved)).toEqual(resolved)
  })
})

describe('customInstructions', () => {
  it('accepts a list or a per-locale map with a global key', () => {
    const map = { '*': ['Keep the tone neutral.'], pl: ['Use the noun form that fits the number.'] }
    expect(AiConfigSchema.parse({ provider: 'google', apiKey: 'k', customInstructions: map }).customInstructions).toEqual(map)
    expect(AiConfigSchema.parse({ provider: 'google', apiKey: 'k', customInstructions: ['a'] }).customInstructions).toEqual(['a'])
    expect(AiFileConfigSchema.parse({ customInstructions: map }).customInstructions).toEqual(map)
    expect(AiConfigSchema.safeParse({ provider: 'google', apiKey: 'k', customInstructions: { pl: 'not a list' } }).success).toBe(false)
  })
})
