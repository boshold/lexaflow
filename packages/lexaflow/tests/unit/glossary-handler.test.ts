import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { ConfigError, resolveConfig, withAdapterUsage } from '@bosdev/lexaflow-library'
import type { AdapterUsage, LexaflowConfig, SuggestGlossaryOptions, SuggestGlossaryResult } from '@bosdev/lexaflow-library'
import { createGroupedCommandHandlers } from '../../src/cli/grouped-commands.js'
import { createJsonReporter } from '../../src/cli/json-reporter.js'
import { writeFileAtomic } from '../../src/cli/atomic-write.js'
import { createFakeGroupEngine } from '../helpers/group-engine.js'

function result(overrides: Partial<SuggestGlossaryResult> = {}): SuggestGlossaryResult {
  return {
    terms: ['Invoice', 'Save'],
    glossary: { es: { Invoice: 'Factura', Save: 'Guardar (file)' } },
    added: { es: { Invoice: 'Factura' } },
    pending: 0,
    errors: [],
    warnings: [],
    ...overrides,
  }
}

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'lexaflow-glossary-')) })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function harness(value: SuggestGlossaryResult | Error = result(), options: { json?: boolean; config?: LexaflowConfig } = {}) {
  let stdout = ''
  let stderr = ''
  const reporter = createJsonReporter({ json: options.json ?? false, isTTY: false, env: {},
    stdout: new Writable({ write(chunk: Buffer, _encoding, done) { stdout += chunk.toString(); done() } }),
    stderr: new Writable({ write(chunk: Buffer, _encoding, done) { stderr += chunk.toString(); done() } }),
  })
  const suggestGlossary = vi.fn(async (_options: SuggestGlossaryOptions) => { if (value instanceof Error) throw value; return value })
  const engine = createFakeGroupEngine({ suggestGlossary })
  const config = options.config ?? resolveConfig({ targetLocales: [], sourceFiles: [], outputFormat: 'i18next', adapter: 'ai', ai: {} })
  const engineFactory = vi.fn(async () => ({ engine, sourceLocale: 'en', config }))
  const handlers = createGroupedCommandHandlers({ engineFactory, importCatalog: vi.fn(), reporter, cwd: dir, env: {}, writeFile: writeFileAtomic })
  return { suggest: (input: Record<string, unknown>) => handlers.glossarySuggest(input), suggestGlossary, engineFactory, stdout: () => stdout, stderr: () => stderr }
}

describe('glossary suggest', () => {
  it.each([
    [{ out: 'g.json' }, '--locales: is required'],
    [{ locales: 'es' }, '--out: is required'],
    [{ locales: 'es', out: 'g.ts' }, '--out: must end in .json, .json5, .yaml or .yml'],
    [{ locales: 'es', out: 'g.json', maxCost: '-1' }, '--max-cost: expected a positive number'],
    [{ locales: 'es', out: 'g.json', maxTerms: '1.5' }, '--max-terms: expected a positive integer'],
    [{ locales: 'es', out: 'g.json', referenceMode: 'copy' }, '--reference-mode: Invalid option'],
  ])('rejects %j before loading the config', async (input, message) => {
    const test = harness()
    expect(await test.suggest(input)).toBe(2)
    expect(test.stderr()).toContain(`INVALID_OPTIONS: ${message}`)
    expect(test.engineFactory).not.toHaveBeenCalled()
  })

  it('passes the existing file to the engine and writes the merged glossary, keeping other locales', async () => {
    const out = join(dir, 'glossary.json')
    writeFileSync(out, JSON.stringify({ es: { Save: 'Guardar (file)' }, de: { Save: 'Speichern' } }))
    const test = harness()
    expect(await test.suggest({ locales: 'es', out: 'glossary.json', fromGlossary: 'de', maxTerms: '20', maxCost: '0.5' })).toBe(0)
    expect(test.suggestGlossary).toHaveBeenCalledWith({
      locales: ['es'],
      existing: { es: { Save: 'Guardar (file)' }, de: { Save: 'Speichern' } },
      fromGlossary: 'de',
      maxTerms: 20,
      maxCost: 0.5,
    })
    expect(JSON.parse(readFileSync(out, 'utf-8'))).toEqual({
      es: { Invoice: 'Factura', Save: 'Guardar (file)' },
      de: { Save: 'Speichern' },
    })
    expect(test.stdout()).toBe('Wrote glossary.json: es +1. Review it, then import it as ai.glossary.\n')
    expect(test.stderr()).toBe('2 candidate term(s) from the de glossary\n')
  })

  it('emits one JSON result with the file and whether it was written', async () => {
    const test = harness(result(), { json: true })
    expect(await test.suggest({ locales: 'es', out: 'g.json', json: true })).toBe(0)
    expect(JSON.parse(test.stdout())).toMatchObject({ added: { es: { Invoice: 'Factura' } }, file: join(dir, 'g.json'), written: true })
  })

  it('passes --reference-mode and prints copy warnings to stderr', async () => {
    const test = harness(result({ warnings: ['tr: most suggestions equal the es reference'] }))
    expect(await test.suggest({ locales: 'tr', out: 'glossary.json', fromGlossary: 'es', referenceMode: 'none' })).toBe(0)
    expect(test.suggestGlossary).toHaveBeenCalledWith(expect.objectContaining({ fromGlossary: 'es', referenceMode: 'none', maxTerms: 50 }))
    expect(test.stderr()).toContain('Warning: tr: most suggestions equal the es reference')
  })

  it('sorts saved glossary terms and keeps existing translations on duplicate keys', async () => {
    const out = join(dir, 'terms.json')
    writeFileSync(out, JSON.stringify({ Peach: 'Melocotón', Apricot: 'Albaricoque' }))
    const test = harness(result({ added: { es: { Zebra: 'Cebra', Apricot: 'Duplicado', Banana: 'Plátano' } } }))
    expect(await test.suggest({ locales: 'es', out })).toBe(0)
    expect(Object.entries(JSON.parse(readFileSync(out, 'utf8')))).toEqual([
      ['Apricot', 'Albaricoque'], ['Banana', 'Plátano'], ['Peach', 'Melocotón'], ['Zebra', 'Cebra'],
    ])
  })

  it('reports unchanged files and individual term errors without overwriting translations', async () => {
    const out = join(dir, 'terms.json')
    const original = '{"Save":"Guardar"}'
    writeFileSync(out, original)
    const test = harness(result({ added: {}, errors: [{ locale: 'es', term: 'Invoice', error: 'No valid translation' }] }))
    expect(await test.suggest({ locales: 'es', out: 'terms.json' })).toBe(1)
    expect(test.stdout()).toBe('Nothing to add; terms.json unchanged\n')
    expect(test.stderr()).toBe('2 candidate term(s) from the source\n[es] Invoice: No valid translation\n')
    expect(readFileSync(out, 'utf8')).toBe(original)
  })

  it('writes YAML for a .yaml file', async () => {
    expect(await harness().suggest({ locales: 'es', out: 'glossary.yaml', wrap: true })).toBe(0)
    expect(readFileSync(join(dir, 'glossary.yaml'), 'utf-8')).toBe('es:\n  Invoice: Factura\n')
  })

  it('writes only new suggestions, not the entries of ai.glossary (#48)', async () => {
    const test = harness(result({ glossary: { es: { Invoice: 'Factura', Save: 'Guardar' }, fr: { Save: 'Enregistrer' } }, added: { es: { Invoice: 'Factura' } } }))
    expect(await test.suggest({ locales: 'es,fr', out: 'glossary.json' })).toBe(0)
    expect(JSON.parse(readFileSync(join(dir, 'glossary.json'), 'utf-8'))).toEqual({ es: { Invoice: 'Factura' } })
  })

  it('writes a flat term map for one locale and extends an existing flat file', async () => {
    const out = join(dir, 'glossary.json')
    expect(await harness(result({ added: { es: { Kran: 'Grúa' } } })).suggest({ locales: 'es', out: 'glossary.json' })).toBe(0)
    expect(JSON.parse(readFileSync(out, 'utf-8'))).toEqual({ Kran: 'Grúa' })
    const second = harness(result({ added: { es: { Gabel: 'Horquilla' } } }))
    expect(await second.suggest({ locales: 'es', out: 'glossary.json' })).toBe(0)
    expect(JSON.parse(readFileSync(out, 'utf-8'))).toEqual({ Gabel: 'Horquilla', Kran: 'Grúa' })
    const twoLocales = harness()
    expect(await twoLocales.suggest({ locales: 'es,fr', out: 'glossary.json' })).toBe(2)
    expect(twoLocales.stderr()).toContain(`GLOSSARY_INVALID: ${out}: a flat { "<term>": "<translation>" } file needs exactly one locale`)
  })

  it('--dry writes nothing and needs no provider', async () => {
    const test = harness(result({ added: {}, pending: 2 }))
    expect(await test.suggest({ locales: 'es', out: 'glossary.json', dry: true })).toBe(0)
    expect(test.stdout()).toBe('Dry run: 2 term(s) to translate; nothing sent, glossary.json not written\n')
    expect(test.suggestGlossary).toHaveBeenCalledWith(expect.objectContaining({ dry: true }))
    expect(test.engineFactory).toHaveBeenCalledWith(expect.objectContaining({ requireAiProvider: false }))
    expect(existsSync(join(dir, 'glossary.json'))).toBe(false)
  })

  it('exits 4 when the budget stops the run and 1 on term errors, after writing what was added', async () => {
    const out = join(dir, 'glossary.json')
    const stopped = harness(result({ stopped: { reason: 'budget', message: 'Estimate $0.06 exceeds budget $0.05; nothing sent', pending: 2 }, added: {} }))
    expect(await stopped.suggest({ locales: 'es', out: 'glossary.json', maxCost: '0.05' })).toBe(4)
    expect(existsSync(out)).toBe(false)
    const failed = harness(result({ errors: [{ locale: 'es', term: 'Save', error: 'invalid output' }] }))
    expect(await failed.suggest({ locales: 'es', out: 'glossary.json' })).toBe(1)
    expect(existsSync(out)).toBe(true)
  })

  it('exits 1 after a fatal stop', async () => {
    const test = harness(result({ stopped: { reason: 'fatal', message: 'Authentication failed', pending: 2 }, added: {} }))
    expect(await test.suggest({ locales: 'es', out: 'glossary.json' })).toBe(1)
  })

  it('renders unknown measurements without hiding subscription zero after a quota stop', async () => {
    const row: AdapterUsage = { requests: 1, inputTokens: null, outputTokens: 0, cacheReadTokens: null, costUsd: 0, paidEquivalentUsd: null, model: 'claude-future', billing: 'subscription' }
    const test = harness(result({ usage: { perLocale: { es: row }, total: row }, stopped: { reason: 'quota', message: 'Plan limit reached', pending: 1 } }))
    expect(await test.suggest({ locales: 'es', out: 'glossary.json' })).toBe(4)
    expect(test.stdout()).toMatch(/es\s+1\s+unknown\s+0\s+unknown\s+\$0\.0000 \(list unknown\)/)
    expect(test.stdout()).toContain('Plan limit reached. 1 term(s) pending.')
    expect(JSON.parse(readFileSync(join(dir, 'glossary.json'), 'utf-8'))).toEqual({ Invoice: 'Factura' })
  })

  it.each([false, true])('renders carried usage on a thrown error without changing its classification, userError=%s', async userError => {
    const config = resolveConfig({ targetLocales: [], sourceFiles: [], outputFormat: 'i18next', adapter: 'ai', ai: { provider: 'claude-code', model: 'claude-future' } })
    const row: AdapterUsage = { requests: 2, inputTokens: 120, outputTokens: null, cacheReadTokens: 0, costUsd: 0, paidEquivalentUsd: null, model: 'claude-future', billing: 'subscription' }
    const error = withAdapterUsage(userError ? new ConfigError('Provider configuration invalid') : new Error('Provider refused tool activity'), row)
    const test = harness(error, { config })
    expect(await test.suggest({ locales: 'es', out: 'glossary.json' })).toBe(userError ? 2 : 1)
    expect(test.stderr()).toContain('Usage (claude-code/claude-future, tier: subscription)')
    expect(test.stderr()).toMatch(/Total\s+2\s+120\s+unknown\s+0\s+\$0\.0000 \(list unknown\)/)
    expect(test.stderr()).toContain(userError ? 'CONFIG_INVALID: Provider configuration invalid' : 'INTERNAL_ERROR: Internal error (Error)')
    expect(test.stderr()).not.toContain('Provider refused tool activity')
    expect(existsSync(join(dir, 'glossary.json'))).toBe(false)
  })

  it('rejects an output file with the wrong shape', async () => {
    writeFileSync(join(dir, 'glossary.json'), JSON.stringify({ es: 5 }))
    const test = harness()
    expect(await test.suggest({ locales: 'es', out: 'glossary.json' })).toBe(2)
    expect(test.stderr()).toContain('expected { "<term>": "<translation>" } or { "<locale>"')
    expect(test.suggestGlossary).not.toHaveBeenCalled()
  })

  it('preserves a malformed glossary and stops before requesting suggestions', async () => {
    const file = join(dir, 'glossary.json')
    const original = '{"private glossary entry":'
    writeFileSync(file, original)
    const test = harness(result(), { json: true })
    expect(await test.suggest({ locales: 'es', out: file })).toBe(2)
    expect(JSON.parse(test.stdout()).error).toEqual({ code: 'GLOSSARY_INVALID', file, message: `${file}: cannot be read or parsed` })
    expect(test.stderr()).not.toContain('private glossary entry')
    expect(test.suggestGlossary).not.toHaveBeenCalled()
    expect(readFileSync(file, 'utf8')).toBe(original)
  })

  it('identifies the output path when writing the glossary fails', async () => {
    const parent = join(dir, 'catalog')
    writeFileSync(parent, 'existing catalog')
    const file = join(parent, 'glossary.json')
    const test = harness(result(), { json: true })
    expect(await test.suggest({ locales: 'es', out: file })).toBe(1)
    expect(JSON.parse(test.stdout()).error).toEqual({ code: 'WRITE_FAILED', file, message: `Glossary file could not be written: ${file}` })
    expect(readFileSync(parent, 'utf8')).toBe('existing catalog')
  })
})
