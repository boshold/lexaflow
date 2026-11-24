import { describe, expect, it } from 'vitest'
import { inspectConfigKeys } from '../../../src/config/unknown-keys.js'

describe('unknown config keys', () => {
  it('keeps custom records, schema hints and strict provider-name validation intact', () => {
    const input = {
      $schema: 'schema.json',
      output: { pluralForms: { 'pl-PL': ['one', 'few', 'many', 'other'] } },
      ai: {
        providers: { unknownProvider: { apiKey: 'test-only' } },
        glossary: { de: { outputDri: 'Ausgabe' } },
        termNotes: { localise: { note: 'Translation verb' } },
        customInstructions: { 'en-US': ['Use US English'] },
      },
    }
    expect(inspectConfigKeys(input)).toEqual({ config: input, warnings: [] })
  })

  it('drops nested unknown values without mutating the source or inspecting their contents', () => {
    const input = { translation: { retries: 2, retryMode: { arbitrary: 'unused' } }, output: { indent: 4, sortKyes: false } }
    const { config, warnings } = inspectConfigKeys(input)
    expect(config).toEqual({ translation: { retries: 2 }, output: { indent: 4 } })
    expect(input.translation.retryMode).toEqual({ arbitrary: 'unused' })
    expect(warnings).toEqual([
      { rule: 'CONFIG_UNKNOWN_KEY', key: 'translation.retryMode', message: 'Unknown config key.' },
      { rule: 'CONFIG_UNKNOWN_KEY', key: 'output.sortKyes', message: 'Unknown config key. Did you mean "sortKeys"?' },
    ])
  })
})
