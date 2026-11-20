import { describe, expect, it } from 'vitest'
import { createSecretRedactor } from '../../src/cli/redact.js'

describe('secret redactor', () => {
  const session = '663b75fa-8090-403d-872f-0e74a240af92'

  it('keeps long values of variables without a secret name, such as ids in paths', () => {
    const redact = createSecretRedactor({ SESSION_ID: session })
    expect(redact(`/tmp/${session}/missing.json`)).toBe(`/tmp/${session}/missing.json`)
  })

  it('redacts values of secret-named variables, registered keys and known key shapes', () => {
    const redact = createSecretRedactor({ DEEPL_AUTH_KEY: 'deepl-secret-value', SHORT_TOKEN: 'abc' })
    redact.add(['config-held-secret', '$ANTHROPIC_API_KEY', undefined])
    expect(redact('a deepl-secret-value b config-held-secret c sk-abcdefgh123 d abc $ANTHROPIC_API_KEY'))
      .toBe('a [redacted] b [redacted] c [redacted] d abc $ANTHROPIC_API_KEY')
  })
})
