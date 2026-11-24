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

  it('uses the source file in diagnostics and leaves ambiguous corrections open', () => {
    const file = '/project/lexaflow.config.json'
    const input = { output: { SORTKEYS: false }, interpolation: { pxffix: '[[' }, OutputDri: 'translations' }
    expect(inspectConfigKeys(input, file)).toEqual({
      config: { output: {}, interpolation: {} },
      warnings: [
        { rule: 'CONFIG_UNKNOWN_KEY', file, key: 'output.SORTKEYS', message: 'Unknown config key. Did you mean "sortKeys"?' },
        { rule: 'CONFIG_UNKNOWN_KEY', file, key: 'interpolation.pxffix', message: 'Unknown config key.' },
        { rule: 'CONFIG_UNKNOWN_KEY', file, key: 'OutputDri', message: 'Unknown config key. Did you mean "outputDir"?' },
      ],
    })
  })

  it('suggests a one-edit correction for a short key without guessing across two edits', () => {
    expect(inspectConfigKeys({ source: { pat: 'accepted', pahtt: 'ignored' } })).toEqual({
      config: { source: {} },
      warnings: [
        { rule: 'CONFIG_UNKNOWN_KEY', key: 'source.pat', message: 'Unknown config key. Did you mean "path"?' },
        { rule: 'CONFIG_UNKNOWN_KEY', key: 'source.pahtt', message: 'Unknown config key.' },
      ],
    })
  })

  it.each([null, 5, ['outputDir']])('leaves invalid root values for schema validation', input => {
    expect(inspectConfigKeys(input)).toEqual({ config: input, warnings: [] })
  })
})
