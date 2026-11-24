import { describe, expect, it } from 'vitest'
import { DEFAULT_MAX_TERMS } from '@bosdev/lexaflow-library'
import { AdoptSchema, GlossarySuggestSchema, ImportSchema, MergeSchema, ProviderSchema, QaSchema, RecoverSchema, ReviewSchema, SetupGitSchema, StatusSchema, TranslateSchema, ValidateSchema } from '../../src/cli/command-options.js'
import { toLogLevel } from '../../src/options.js'

describe('CLI argument contracts', () => {
  it('preserves selection order, removes duplicates and rejects missing list entries', () => {
    expect(TranslateSchema.parse({ locales: ' fr, de ,fr ', keys: 'cart.*' })).toEqual({ locales: ['fr', 'de'], keys: 'cart.*' })
    for (const locales of ['fr,', ',de', '  ', 'en, ,de', 4]) expect(StatusSchema.safeParse({ locales }).success).toBe(false)
    expect(AdoptSchema.safeParse({}).success).toBe(false)
    expect(StatusSchema.parse({})).toEqual({})
  })

  it('accepts finite positive dollar amounts in decimal and scientific notation', () => {
    for (const value of ['.01', '1.', '2.14', '3e-4', '4E+2', '12.25', '2e10']) expect(ReviewSchema.parse({ maxCost: value }).maxCost).toBe(Number(value))
    for (const value of ['0', '-1', ' ', '0x10', '2e999', '2.3.4', '1USD', 'USD1', 'Infinity', '1e', 'e2']) {
      expect(TranslateSchema.safeParse({ maxCost: value }).success).toBe(false)
    }
  })

  it('bounds batch timeouts and identifiers', () => {
    for (const value of ['.25', '2.55', '43200']) expect(TranslateSchema.parse({ batchTimeout: value }).batchTimeout).toBe(Number(value))
    for (const value of ['-1', '0', '43200.01', '1e3', '5m', '.']) expect(TranslateSchema.safeParse({ batchTimeout: value }).success).toBe(false)
    for (const batchAdopt of ['a', 'A_2-z', 'a'.repeat(128)]) expect(TranslateSchema.parse({ batchAdopt }).batchAdopt).toBe(batchAdopt)
    for (const batchAdopt of ['', ' abc', 'a!', 'a'.repeat(129)]) expect(TranslateSchema.safeParse({ batchAdopt }).success).toBe(false)
  })

  it('rejects conflicting batch operations before running the adapter', () => {
    const actions = ['batchCancel', 'batchDiscard', 'batchDiscardPending']
    for (const action of actions) {
      expect(TranslateSchema.parse({ [action]: true })).toEqual({ [action]: true })
      for (const other of actions.filter(value => value !== action)) {
        expect(TranslateSchema.safeParse({ [action]: true, [other]: true }).error?.issues[0]?.message)
          .toBe('Choose one of --batch-cancel, --batch-discard and --batch-discard-pending')
      }
      for (const mode of ['dry', 'check', 'watch']) {
        expect(TranslateSchema.safeParse({ [action]: true, [mode]: true }).error?.issues[0]?.message)
          .toBe('Batch cancel and discard cannot run with --dry, --check or --watch')
      }
    }
    for (const flags of [{ batchTimeout: '1' }, { batchAdopt: 'id' }, ...actions.map(action => ({ [action]: true }))]) {
      expect(TranslateSchema.safeParse({ ...flags, batch: false }).error?.issues[0]?.message)
        .toBe('--no-batch cannot be combined with other --batch-* options')
    }
    expect(TranslateSchema.parse({ watch: true, batch: false })).toEqual({ watch: true, batch: false })
    expect(TranslateSchema.safeParse({ watch: true, batch: true }).error?.issues[0]?.message).toBe('Batch mode cannot run with --watch')
  })

  it('keeps adopted translations protected unless force is explicit', () => {
    for (const option of ['force', 'prune', 'resetLock']) {
      expect(TranslateSchema.safeParse({ mode: 'missing', [option]: true }).error?.issues[0]?.message).toBe('Missing mode cannot force, prune or reset the lock')
    }
    for (const flags of [{}, { force: true, humanEdits: 'preserve' }]) {
      expect(TranslateSchema.safeParse({ includeAdopted: true, ...flags }).error?.issues[0]?.message)
        .toBe('--include-adopted requires --force and cannot be combined with --human-edits preserve')
    }
    expect(TranslateSchema.parse({ includeAdopted: true, force: true })).toEqual({ includeAdopted: true, force: true })
  })

  it('retains the structured issue code and flag names for every custom option conflict', () => {
    for (const [schema, flags, words] of [
      [TranslateSchema, { verbose: true, quiet: true }, ['--verbose', '--quiet']],
      [TranslateSchema, { batchCancel: true, batchDiscard: true }, ['--batch-cancel', '--batch-discard']],
      [TranslateSchema, { batchCancel: true, dry: true }, ['--dry', '--check']],
      [TranslateSchema, { batch: true, watch: true }, ['--watch']],
      [TranslateSchema, { batch: false, batchTimeout: '2' }, ['--no-batch']],
      [TranslateSchema, { mode: 'missing', force: true }, ['force']],
      [TranslateSchema, { includeAdopted: true }, ['--force']],
      [QaSchema, { since: 'main', baseline: 'baseline.json' }, ['--since', '--baseline']],
      [QaSchema, { limit: '1', all: true }, ['--limit', '--all']],
    ] as const) {
      const issue = schema.safeParse(flags).error?.issues[0]
      expect(issue?.code).toBe('custom')
      for (const word of words) expect(issue?.message).toContain(word)
    }
  })

  it('resolves log levels and rejects conflicting flags', () => {
    expect(toLogLevel({})).toBe(3)
    expect(toLogLevel({ quiet: true })).toBe(2)
    expect(toLogLevel({ verbose: true })).toBe(4)
    expect(toLogLevel({ verbose: 'yes', quiet: 'yes' })).toBe(3)
    for (const schema of [TranslateSchema, ReviewSchema]) {
      expect(schema.safeParse({ verbose: true, quiet: true }).error?.issues[0]?.message).toBe('Choose either --verbose or --quiet')
      for (const flags of [{ quiet: true }, { verbose: true }]) expect(schema.parse(flags)).toEqual(flags)
    }
  })

  it('limits QA results and selects one comparison source', () => {
    expect(QaSchema.parse({ limit: '0', since: 'main' })).toEqual({ limit: 0, since: 'main' })
    expect(QaSchema.safeParse({ limit: '0', all: true }).error?.issues[0]?.message).toBe('Choose either --limit or --all')
    for (const option of ['baseline', 'writeBaseline']) {
      expect(QaSchema.safeParse({ since: 'main', [option]: 'qa.json' }).error?.issues[0]?.message).toBe('--since cannot be combined with --baseline or --write-baseline')
    }
    for (const limit of ['-1', '1.5', '1e2', '1x', 'x1', '']) expect(QaSchema.safeParse({ limit }).success).toBe(false)
  })

  it('checks glossary file types, default size and positive integer limits', () => {
    for (const ext of ['json', 'JSON5', 'yaml', 'YML']) {
      const options = { locales: 'fr', out: 'terms.' + ext }
      expect(GlossarySuggestSchema.parse(options)).toEqual({ ...options, locales: ['fr'], maxTerms: DEFAULT_MAX_TERMS })
      expect(GlossarySuggestSchema.parse({ ...options, maxTerms: '1' }).maxTerms).toBe(1)
    }
    for (const maxTerms of ['0', '-1', '1.1', 'x2', '2x']) {
      expect(GlossarySuggestSchema.safeParse({ locales: 'fr', out: 'terms.yaml', maxTerms }).success).toBe(false)
    }
    expect(GlossarySuggestSchema.safeParse({ locales: 'fr', out: 'terms.csv' }).error?.issues[0]?.message).toBe('must end in .json, .json5, .yaml or .yml')
  })

  it('rejects unknown flags and checks required paths before reading files', () => {
    for (const schema of [TranslateSchema, StatusSchema, ValidateSchema, AdoptSchema, QaSchema, ReviewSchema, MergeSchema, ImportSchema, GlossarySuggestSchema, ProviderSchema, SetupGitSchema, RecoverSchema]) {
      expect(schema.safeParse({ unknown: true }).error?.issues.some(issue => issue.code === 'unrecognized_keys')).toBe(true)
    }
    const options = { input: 'fr.json', output: 'source', format: 'vue-i18n' }
    expect(ImportSchema.parse(options)).toEqual(options)
    expect(ImportSchema.safeParse({ ...options, output: '  ' }).error?.issues[0]?.message).toBe('must not be empty')
    expect(ImportSchema.safeParse({ ...options, input: undefined }).error?.issues[0]?.message).toBe('is required')
    expect(ImportSchema.safeParse({ ...options, input: 1 }).error?.issues[0]?.message).toBe('expected a value')
    expect(MergeSchema.safeParse({ sources: [] }).success).toBe(false)
  })
  it('parses documented operating modes for less frequent commands', () => {
    expect(TranslateSchema.parse({ mode: 'incremental' })).toEqual({ mode: 'incremental' })
    expect(AdoptSchema.parse({ locales: 'ja', origin: 'baseline' })).toEqual({ locales: ['ja'], origin: 'baseline' })
    expect(ReviewSchema.parse({ minSeverity: 'info' })).toEqual({ minSeverity: 'info' })
    expect(ImportSchema.parse({ input: 'a', output: 'b', format: 'i18next' }).format).toBe('i18next')
    expect(ProviderSchema.parse({ list: true })).toEqual({ list: true })
    expect(SetupGitSchema.parse({ command: 'pnpm exec lexaflow' })).toEqual({ command: 'pnpm exec lexaflow' })
    expect(RecoverSchema.parse({ dryRun: true })).toEqual({ dryRun: true })
    expect(QaSchema.parse({ all: true })).toEqual({ all: true })
    expect(QaSchema.parse({ limit: '12' })).toEqual({ limit: 12 })
    expect(GlossarySuggestSchema.parse({ locales: 'de', out: 'terms.yml', maxTerms: '25' }).maxTerms).toBe(25)
  })

  it('explains invalid numeric inputs and identifies the option that needs correction', () => {
    for (const [key, value, message] of [
      ['maxCost', 'usd', 'expected a positive number'], ['maxCost', '0', 'expected a positive number'],
      ['batchTimeout', '1s', 'expected a positive number of minutes'], ['batchTimeout', '0', 'expected a positive number of minutes'],
      ['batchTimeout', '43201', 'at most 43200 minutes (30 days)'], ['batchAdopt', '!', 'expected a batch id (letters, digits, _ and -)'],
    ] as const) {
      expect(TranslateSchema.safeParse({ [key]: value }).error?.issues[0]).toMatchObject({ path: [key], message })
    }
    for (const maxTerms of ['0', 'x1', '1x']) {
      expect(GlossarySuggestSchema.safeParse({ locales: 'de', out: 'out.json', maxTerms }).error?.issues[0])
        .toMatchObject({ path: ['maxTerms'], message: 'expected a positive integer' })
    }
    expect(QaSchema.safeParse({ limit: '-1' }).error?.issues[0]).toMatchObject({ path: ['limit'], message: 'expected a non-negative integer' })
    expect(StatusSchema.safeParse({ locales: 1 }).error?.issues[0]).toMatchObject({ path: ['locales'], message: 'expected a comma-separated list' })
  })

})
