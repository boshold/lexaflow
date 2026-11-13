import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { LexaflowConfig, LexaflowEngine, SuggestGlossaryOptions, SuggestGlossaryResult } from '@bosdev/lexaflow-library'

const loggerLog = vi.hoisted(() => vi.fn())
const loggerError = vi.hoisted(() => vi.fn())

vi.mock('@bosdev/lexaflow-library', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@bosdev/lexaflow-library')>()
  return {
    adapterCapabilities: actual.adapterCapabilities,
    effectiveTier: actual.effectiveTier,
    isAiProvider: actual.isAiProvider,
    parseSourceFile: actual.parseSourceFile,
    serializeSourceFile: actual.serializeSourceFile,
    createEngine: vi.fn(),
    loadLexaflowConfig: vi.fn(),
    createLogger: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: loggerError, debug: vi.fn(), log: loggerLog })),
  }
})

import { createEngine, loadLexaflowConfig } from '@bosdev/lexaflow-library'
import { glossarySuggestHandler } from '../../src/cli/commands/glossary.js'

const mockLoadConfig = vi.mocked(loadLexaflowConfig)
const mockCreateEngine = vi.mocked(createEngine)

function result(overrides: Partial<SuggestGlossaryResult> = {}): SuggestGlossaryResult {
  return {
    terms: ['Invoice', 'Save'],
    glossary: { es: { Invoice: 'Factura', Save: 'Guardar (file)' } },
    added: { es: { Invoice: 'Factura' } },
    pending: 0,
    errors: [],
    ...overrides,
  }
}

function engineReturning(value: SuggestGlossaryResult): LexaflowEngine & { suggestGlossary: ReturnType<typeof vi.fn> } {
  const engine = {
    translate: vi.fn(),
    validate: vi.fn(),
    status: vi.fn(),
    adopt: vi.fn(),
    mergeLocks: vi.fn(),
    watch: vi.fn(),
    stopWatch: vi.fn(),
    suggestGlossary: vi.fn(async (_options: SuggestGlossaryOptions) => value),
  }
  mockCreateEngine.mockReturnValue(engine)
  return engine
}

describe('glossarySuggestHandler', () => {
  let dir: string

  beforeEach(() => {
    vi.clearAllMocks()
    dir = mkdtempSync(join(tmpdir(), 'lexaflow-glossary-'))
    mockLoadConfig.mockResolvedValue({ adapter: 'ai' } as LexaflowConfig)
  })

  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('requires --locales and a supported --out file', async () => {
    expect(await glossarySuggestHandler({ out: join(dir, 'g.json') })).toBe(2)
    expect(await glossarySuggestHandler({ locales: 'es' })).toBe(2)
    expect(await glossarySuggestHandler({ locales: 'es', out: join(dir, 'g.ts') })).toBe(2)
    expect(await glossarySuggestHandler({ locales: 'es', out: join(dir, 'g.json'), maxCost: '-1' })).toBe(2)
    expect(mockCreateEngine).not.toHaveBeenCalled()
  })

  it('passes the existing file to the engine and writes the merged glossary, keeping other locales', async () => {
    const out = join(dir, 'glossary.json')
    writeFileSync(out, JSON.stringify({ es: { Save: 'Guardar (file)' }, de: { Save: 'Speichern' } }))
    const engine = engineReturning(result())

    expect(await glossarySuggestHandler({ locales: 'es', out, fromGlossary: 'de', maxTerms: '20', maxCost: '0.5' })).toBe(0)
    expect(engine.suggestGlossary).toHaveBeenCalledWith({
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
    expect(loggerLog).toHaveBeenCalledWith(`Wrote ${out}: es +1. Review it, then import it as ai.glossary.`)
  })

  it('writes YAML for a .yaml file', async () => {
    const out = join(dir, 'glossary.yaml')
    engineReturning(result())
    expect(await glossarySuggestHandler({ locales: 'es', out })).toBe(0)
    expect(readFileSync(out, 'utf-8')).toBe('es:\n  Invoice: Factura\n  Save: Guardar (file)\n')
  })

  it('--dry writes nothing', async () => {
    const out = join(dir, 'glossary.json')
    const engine = engineReturning(result({ added: {}, pending: 2 }))

    expect(await glossarySuggestHandler({ locales: 'es', out, dry: true })).toBe(0)
    expect(engine.suggestGlossary).toHaveBeenCalledWith(expect.objectContaining({ dry: true }))
    expect(existsSync(out)).toBe(false)
  })

  it('exits 4 when the budget stops the run and 3 on term errors, after writing what was added', async () => {
    const out = join(dir, 'glossary.json')
    engineReturning(result({ stopped: { reason: 'budget', message: 'Estimate $0.06 exceeds budget $0.05; nothing sent', pending: 2 }, added: {} }))
    expect(await glossarySuggestHandler({ locales: 'es', out, maxCost: '0.05' })).toBe(4)
    expect(existsSync(out)).toBe(false)

    engineReturning(result({ errors: [{ locale: 'es', term: 'Save', error: 'invalid output' }] }))
    expect(await glossarySuggestHandler({ locales: 'es', out })).toBe(3)
    expect(existsSync(out)).toBe(true)
  })

  it('rejects an output file with the wrong shape', async () => {
    const out = join(dir, 'glossary.json')
    writeFileSync(out, JSON.stringify({ es: 'not a map' }))
    engineReturning(result())
    expect(await glossarySuggestHandler({ locales: 'es', out })).toBe(3)
    expect(loggerError).toHaveBeenCalledWith('Glossary suggestion failed:', expect.objectContaining({ message: expect.stringContaining('expected { "<locale>"') }))
  })
})
