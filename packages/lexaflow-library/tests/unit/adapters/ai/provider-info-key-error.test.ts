import { describe, expect, it } from 'vitest'
import { aiKeyMissingError } from '../../../../src/adapters/ai/provider-info.js'

describe('aiKeyMissingError', () => {
  it('names an env reference', () => {
    expect(aiKeyMissingError('anthropic', '$MY_KEY').message).toContain('("$MY_KEY")')
  })

  it('never repeats a literal configured value', () => {
    const message = aiKeyMissingError('anthropic', 'sk-ant-literal-secret ').message
    expect(message).not.toContain('sk-ant-literal-secret')
    expect(message).toContain('ai.providers.anthropic.apiKey resolved to an empty value')
  })
})
