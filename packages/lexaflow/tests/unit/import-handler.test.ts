import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { tmpdir } from 'node:os'
import type { TranslationEntry } from '@bosdev/lexaflow-library'

const mockParse = vi.fn<(content: string, locale: string) => TranslationEntry[]>()

vi.mock('@bosdev/lexaflow-library', async importOriginal => ({
  serializeSourceFile: (await importOriginal<typeof import('@bosdev/lexaflow-library')>()).serializeSourceFile,
  resolveEmitter: vi.fn(() => ({
    name: 'mock',
    parse: mockParse,
    emit: vi.fn(),
    getOutputPath: vi.fn(),
    getInterpolationConfig: vi.fn(() => ({ prefix: '{', suffix: '}' })),
  })),
  createLogger: vi.fn(() => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  })),
}))

import { resolveEmitter } from '@bosdev/lexaflow-library'
import { importHandler } from '../../src/cli/commands/import.js'

let testDir: string

describe('importHandler', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    testDir = resolve(tmpdir(), `lexaflow-import-test-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    mkdirSync(testDir, { recursive: true })
  })

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true })
  })

  it('reads and converts format', async () => {
    const inputPath = resolve(testDir, 'de.json')
    const outputPath = resolve(testDir, 'source.json')
    writeFileSync(inputPath, JSON.stringify({ 'nav.home': 'Startseite' }))

    mockParse.mockReturnValue([
      { key: 'nav.home', value: 'Startseite', namespace: 'common', sourceFile: 'de.json' },
    ])

    const code = await importHandler({
      format: 'vue-i18n',
      input: inputPath,
      output: outputPath,
    })

    expect(code).toBe(0)
    expect(resolveEmitter).toHaveBeenCalledWith('vue-i18n')
    expect(mockParse).toHaveBeenCalled()

    const result = JSON.parse(readFileSync(outputPath, 'utf-8'))
    expect(result['nav.home']).toBe('Startseite')
  })

  it('returns 2 when required options missing', async () => {
    const code = await importHandler({ format: '', input: '', output: '' })
    expect(code).toBe(2)
  })

  it('returns 0 with warning when no entries found', async () => {
    const inputPath = resolve(testDir, 'empty.json')
    const outputPath = resolve(testDir, 'out.json')
    writeFileSync(inputPath, '{}')
    mockParse.mockReturnValue([])

    const code = await importHandler({
      format: 'vue-i18n',
      input: inputPath,
      output: outputPath,
    })

    expect(code).toBe(0)
  })

  it('returns 2 on unknown format', async () => {
    vi.mocked(resolveEmitter).mockImplementationOnce(() => {
      throw new Error('Unknown output format: unknown')
    })

    const inputPath = resolve(testDir, 'test.json')
    writeFileSync(inputPath, '{}')

    const code = await importHandler({
      format: 'unknown',
      input: inputPath,
      output: resolve(testDir, 'out.json'),
    })

    expect(code).toBe(2)
  })

  it.each([
    ['source.json5', (content: string) => expect(content).toBe("{\n  'nav.home': 'Startseite',\n}\n")],
    ['source.yaml', (content: string) => expect(content).toBe('nav.home: Startseite\n')],
    ['source.yml', (content: string) => expect(content).toBe('nav.home: Startseite\n')],
    ['source.json', (content: string) => expect(content).toBe('{\n  "nav.home": "Startseite"\n}\n')],
  ])('writes %s in the format of its extension', async (file, check) => {
    const inputPath = resolve(testDir, 'de.json')
    writeFileSync(inputPath, '{}')
    mockParse.mockReturnValue([{ key: 'nav.home', value: 'Startseite', namespace: 'common', sourceFile: 'de.json' }])

    expect(await importHandler({ format: 'vue-i18n', input: inputPath, output: resolve(testDir, file) })).toBe(0)
    check(readFileSync(resolve(testDir, file), 'utf-8'))
  })
})
