import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { composeGroupEngine } from '../../src/api/group-engine.js'
import { suggestGlossary } from '../../src/core/glossary.js'
import { buildSourceCatalog } from '../../src/core/source-catalog.js'
import { GroupConfigSchema } from '../../src/types/group-engine.js'
import type { GroupEngineServices } from '../../src/types/group-engine.js'
import type { AdapterEstimate, AdapterUsage, TranslateBatchRequest, TranslateBatchResult, TranslationAdapter } from '../../src/types/adapter.js'

const cli = vi.hoisted(() => ({ createEngine: vi.fn(), loadConfig: vi.fn(), output: '' }))
vi.mock('@bosdev/lexaflow-library', async importOriginal => ({
  ...await importOriginal<typeof import('@bosdev/lexaflow-library')>(),
  createLoadedEngine: cli.createEngine,
  loadLexaflowConfigWithSources: cli.loadConfig,
}))
import { createRuntimeHandlers } from '../../../lexaflow/src/cli/grouped-runtime.js'
import { createJsonReporter } from '../../../lexaflow/src/cli/json-reporter.js'

function glossarySuggestHandler(options: Record<string, unknown>, cwd: string) {
  const sink = new Writable({ write(chunk: Buffer, _encoding, done) { cli.output += chunk.toString(); done() } })
  const reporter = createJsonReporter({ json: false, stdout: sink, stderr: sink, env: {}, isTTY: false })
  return createRuntimeHandlers({ cwd, reporter }).glossarySuggest(options)
}

const directories: string[] = []
afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }) })
beforeEach(() => { vi.clearAllMocks(); cli.output = '' })

const source = { 'crane.label': 'Kran', 'crane.action': 'Kran bestellen', 'fork.label': 'Gabel', 'fork.action': 'Gabel bestellen',
  brand: { $value: 'Privatebrand', $raw: true }, otherBrand: { $value: 'Privatebrand', $raw: true } }
const glossary = { es: { Kran: 'Grúa', Gabel: 'Horquilla' }, en: { Kran: 'Crane', Gabel: 'Fork' }, tr: { ConfigOnly: 'Yapılandırma' } }
const measure: AdapterEstimate & AdapterUsage = { requests: 1, inputTokens: 10, outputTokens: 5, costUsd: 0.02,
  paidEquivalentUsd: 0.02, model: 'fake/offline', billing: 'paid' }

function fixture(translate?: (request: TranslateBatchRequest) => TranslateBatchResult) {
  const config = GroupConfigSchema.parse({ sourceLocale: 'de', targetLocales: ['tr'], sourceFiles: ['lexaflow.de.json'],
    outputFormat: 'vue-i18n', adapter: 'fake', ai: { provider: 'openai', glossary } })
  const catalog = buildSourceCatalog(source, { file: 'lexaflow.de.json', namespace: '' })
  const adapter: TranslationAdapter = {
    name: 'offline',
    translateBatch: vi.fn(async (request: TranslateBatchRequest) => translate?.(request) ?? ({
      translations: request.texts.map(text => ({ id: text.id, translatedValue: `tr:${text.value}` })), usage: measure,
    })),
    estimate: vi.fn(async (_request: TranslateBatchRequest) => measure),
    checkStatus: vi.fn(async () => ({ available: true })),
    validateConfig: vi.fn(),
  }
  const getAdapter = vi.fn(() => adapter)
  const unavailable = async (): Promise<never> => { throw new Error('Unexpected grouped service') }
  const services: GroupEngineServices = {
    translate: unavailable, validate: unavailable, status: unavailable, qa: unavailable, review: unavailable, adopt: unavailable,
    mergeLocks: unavailable, watch: unavailable, async stopWatch() {},
    suggestGlossary: options => suggestGlossary({ sourceLocale: config.sourceLocale, entries: catalog.entries,
      glossary: config.ai?.glossary ?? {}, getAdapter }, options),
  }
  const engine = composeGroupEngine(services)
  cli.createEngine.mockReturnValue(engine)
  cli.loadConfig.mockResolvedValue({ config, cwd: process.cwd(), configFiles: [] })
  return { adapter, config, engine, getAdapter }
}

async function outputFile() {
  const cwd = await mkdtemp(join(tmpdir(), 'lexaflow-grouped-glossary-'))
  directories.push(cwd)
  return { cwd, out: join(cwd, 'glossary.json') }
}

function referenceMeaning(value: string) {
  return `Meaning (es translation; do not copy it unless it is a proper noun): ${value}`
}

describe('grouped glossary compatibility', () => {
  it.each([
    { mode: 'hint' as const, fork: referenceMeaning('Horquilla'), crane: referenceMeaning('Grúa') },
    { mode: 'pivot' as const, fork: `${referenceMeaning('Horquilla')}\nEnglish: Fork`, crane: `${referenceMeaning('Grúa')}\nEnglish: Crane` },
    { mode: 'none' as const, fork: '', crane: '' },
  ])('keeps $mode reference payloads through the injected grouped facade', async ({ mode, fork, crane }) => {
    const f = fixture()
    const before = structuredClone(f.config)
    const result = await f.engine.suggestGlossary({ locales: ['tr'], fromGlossary: 'es', referenceMode: mode })
    expect(f.adapter.translateBatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sourceLocale: 'de', targetLocale: 'tr', texts: [
      expect.objectContaining({ id: 'glossary::0', key: 'glossary', value: 'Gabel', note: ['Used in: Gabel bestellen', fork].filter(Boolean).join('\n') }),
      expect.objectContaining({ id: 'glossary::1', key: 'glossary', value: 'Kran', note: ['Used in: Kran bestellen', crane].filter(Boolean).join('\n') }),
    ] }))
    expect(result).toMatchObject({ terms: ['Gabel', 'Kran'], added: { tr: { Gabel: 'tr:Gabel', Kran: 'tr:Kran' } },
      glossary: { tr: { ConfigOnly: 'Yapılandırma', Gabel: 'tr:Gabel', Kran: 'tr:Kran' } }, pending: 0, errors: [], warnings: [],
      usage: { perLocale: { tr: measure }, total: measure } })
    expect(f.config).toEqual(before)
  })

  it('retains default pivot/hint and source extraction excluding raw values', async () => {
    const pivot = fixture()
    await pivot.engine.suggestGlossary({ locales: ['tr'], fromGlossary: 'es' })
    expect(pivot.adapter.translateBatch).toHaveBeenCalledWith(expect.objectContaining({ texts: expect.arrayContaining([
      expect.objectContaining({ value: 'Kran', note: expect.stringContaining('English: Crane') }),
    ]) }))
    const hint = fixture()
    if (!hint.config.ai) throw new Error('Expected AI config')
    delete hint.config.ai.glossary.en
    await hint.engine.suggestGlossary({ locales: ['tr'], fromGlossary: 'es' })
    expect(hint.adapter.translateBatch).toHaveBeenCalledWith(expect.objectContaining({ texts: expect.arrayContaining([
      expect.objectContaining({ value: 'Kran', note: `Used in: Kran bestellen\n${referenceMeaning('Grúa')}` }),
    ]) }))
    const extracted = await fixture().engine.suggestGlossary({ locales: ['tr'] })
    expect(extracted.terms).toEqual(['Gabel', 'Kran'])
  })

  it('returns without constructing an adapter when existing terms cover the request', async () => {
    const f = fixture()
    const result = await f.engine.suggestGlossary({ locales: ['tr'], fromGlossary: 'es', existing: { tr: { gabel: 'Çatal', Kran: 'Vinç' } } })
    expect(result).toMatchObject({ added: {}, pending: 0, glossary: { tr: { ConfigOnly: 'Yapılandırma', gabel: 'Çatal', Kran: 'Vinç' } } })
    expect(f.getAdapter).not.toHaveBeenCalled()
  })

  it('retains CLI reference options and writes only additions, preserving other locales and file terms', async () => {
    const f = fixture()
    const { cwd, out } = await outputFile()
    await writeFile(out, JSON.stringify({ tr: { Gabel: 'Çatal' }, fr: { Save: 'Enregistrer' } }))
    expect(await glossarySuggestHandler({ locales: 'tr', out, fromGlossary: 'es', referenceMode: 'none' }, cwd)).toBe(0)
    expect(f.adapter.translateBatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ texts: [
      expect.objectContaining({ value: 'Kran', note: 'Used in: Kran bestellen' }),
    ] }))
    expect(JSON.parse(await readFile(out, 'utf8'))).toEqual({ tr: { Gabel: 'Çatal', Kran: 'tr:Kran' }, fr: { Save: 'Enregistrer' } })
    expect(cli.output).toContain('Review it, then import it as ai.glossary.')
  })

  it('retains CLI dry estimates without translating or creating an output file', async () => {
    const f = fixture()
    const { cwd, out } = await outputFile()
    expect(await glossarySuggestHandler({ locales: 'tr', out, fromGlossary: 'es', dry: true }, cwd)).toBe(0)
    expect(f.adapter.translateBatch).not.toHaveBeenCalled()
    expect(f.adapter.estimate).toHaveBeenCalledOnce()
    expect(await readdir(cwd)).toEqual([])
    expect(cli.output).toContain('2 term(s) to translate; nothing sent')
  })

  it('retains CLI budget stop and existing file bytes', async () => {
    const f = fixture()
    const { cwd, out } = await outputFile()
    const original = '{\n  "tr": { "Gabel": "Çatal" }\n}\n'
    await writeFile(out, original)
    expect(await glossarySuggestHandler({ locales: 'tr', out, fromGlossary: 'es', maxCost: '0.01' }, cwd)).toBe(4)
    expect(f.adapter.translateBatch).not.toHaveBeenCalled()
    expect(await readFile(out, 'utf8')).toBe(original)
    expect(cli.output).toContain('Estimate $0.02 exceeds budget $0.01')
  })

  it('writes accepted partial suggestions before reporting per-term failure', async () => {
    fixture(request => ({ translations: [{ id: request.texts[0]!.id, translatedValue: 'Çatal' }],
      errors: [{ id: request.texts[1]!.id, error: 'Rejected suggestion' }], usage: measure }))
    const { cwd, out } = await outputFile()
    expect(await glossarySuggestHandler({ locales: 'tr', out, fromGlossary: 'es', referenceMode: 'hint' }, cwd)).toBe(1)
    expect(JSON.parse(await readFile(out, 'utf8'))).toEqual({ Gabel: 'Çatal' })
    expect(cli.output).toContain('[tr] Kran: Rejected suggestion')
  })
})
