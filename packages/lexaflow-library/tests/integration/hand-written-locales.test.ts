import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MockLanguageModelV4 } from 'ai/test'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { AiAdapter } from '../../src/adapters/ai/adapter.js'
import { AiConfigSchema } from '../../src/adapters/ai/schema.js'
import { createEngine } from '../../src/api/engine.js'
import { runPipeline } from '../../src/core/engine.js'
import { runReview } from '../../src/core/review.js'
import { VueI18nEmitter } from '../../src/emitters/vue-i18n.js'
import { hash } from '../../src/lock/hasher.js'
import { LockManager } from '../../src/lock/manager.js'
import type { TranslationLock } from '../../src/lock/manager.js'
import type { AiConfig, LexaflowConfig, OutputConfig } from '../../src/types/config.js'
import type { TranslateOptions, TranslateResult } from '../../src/types/engine.js'
import { outputItems } from '../unit/adapters/ai/forms.js'
import { scriptedModel } from '../unit/adapters/ai/mock-model.js'
import type { ScriptedResponse } from '../unit/adapters/ai/mock-model.js'

const testDirs: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of testDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const translation = { concurrency: 1, retries: 0, failureMode: 'continue' } as const
const emitter = new VueI18nEmitter({ namespaceMode: 'merge' })

const PayloadSchema = z.object({
  targetLanguage: z.object({ code: z.string() }),
  items: z.array(z.object({ id: z.string(), text: z.string(), pipeForms: z.number().optional(), pipeCategories: z.string().optional() })),
})
type PayloadItem = z.infer<typeof PayloadSchema>['items'][number]
interface SentItem { locale: string; text: string }

const ReviewPayloadSchema = z.object({
  targetLanguage: z.object({ code: z.string() }),
  items: z.array(z.object({ id: z.string(), source: z.string(), translation: z.string() })),
})

function userText(prompt: MockLanguageModelV4['doGenerateCalls'][number]['prompt']): string {
  return prompt
    .filter(message => message.role === 'user')
    .flatMap(message => message.content)
    .flatMap(part => part.type === 'text' ? [part.text] : [])
    .join('')
}

/** Translator that answers `<locale> <text>` per form (or `answer`) and records what it was sent */
function translator(sent: SentItem[], answer?: (item: PayloadItem, locale: string) => string): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    provider: 'mock-provider',
    modelId: 'mock-model',
    doGenerate: async (options) => {
      const payload = PayloadSchema.parse(JSON.parse(userText(options.prompt)))
      const locale = payload.targetLanguage.code
      sent.push(...payload.items.map(item => ({ locale, text: item.text })))
      const items = outputItems(payload.items, item => answer?.(item, locale) ?? Array.from({ length: item.pipeForms ?? 1 }, () => `${locale} ${item.text}`).join(' | '))
      return {
        content: [{ type: 'text', text: JSON.stringify({ items }) }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } },
        response: { modelId: 'mock-model' },
        warnings: [],
      }
    },
  })
}

interface Project {
  dir: string
  config: LexaflowConfig
  ai: AiConfig
  source(values: Record<string, string>): void
  values(locale: string): Record<string, string>
  output(locale: string): string
  write(locale: string, values: Record<string, string>): void
  lock(): Promise<TranslationLock>
  translate(options?: TranslateOptions, answer?: (item: PayloadItem, locale: string) => string): Promise<{ result: TranslateResult; sent: SentItem[] }>
  check(options?: TranslateOptions): Promise<TranslateResult>
}

function project(
  source: Record<string, string>,
  options: { targetLocales?: string[]; handWrittenLocales?: string[]; output?: Partial<OutputConfig>; ai?: Record<string, unknown> } = {},
): Project {
  const dir = mkdtempSync(join(tmpdir(), 'lexaflow-hand-written-'))
  testDirs.push(dir)
  const ai = AiConfigSchema.parse({ provider: 'google', apiKey: 'not-a-real-key', review: false, batchSize: 20, ...options.ai })
  const config: LexaflowConfig = {
    sourceLocale: 'de',
    targetLocales: options.targetLocales ?? ['en', 'cs'],
    handWrittenLocales: options.handWrittenLocales ?? ['en'],
    sourceFiles: ['de.json'],
    outputFormat: 'vue-i18n',
    outputDir: join(dir, 'output'),
    lockFile: join(dir, '.lexaflow-lock.json'),
    interpolation: { prefix: '{', suffix: '}' },
    contextSeparator: ' > ',
    output: { namespaceMode: 'merge', indent: 2, sortKeys: true, flatKeys: false, ...options.output },
    watch: { debounce: 500 },
    translation,
    validation: {
      keyCollisions: true,
      crossFileCollisions: false,
      requiredSuffixes: [],
      orphanedKeys: 'ignore',
      dollarCheck: true,
      consistentInterpolation: true,
    },
    adapter: 'ai',
    ai,
  }
  const outputFile = (locale: string): string => readFileSync(join(dir, 'output', `${locale}.json`), 'utf8')
  const sourceFile = (values: Record<string, string>): void => writeFileSync(join(dir, 'de.json'), JSON.stringify(values))
  sourceFile(source)
  return {
    dir,
    config,
    ai,
    source: sourceFile,
    output: outputFile,
    values: locale => z.record(z.string(), z.string()).parse(JSON.parse(outputFile(locale))),
    write: (locale, values) => {
      mkdirSync(join(dir, 'output'), { recursive: true })
      writeFileSync(join(dir, 'output', `${locale}.json`), `${JSON.stringify(values, null, 2)}\n`)
    },
    lock: () => new LockManager(config.lockFile).read(),
    translate: async (translateOptions = {}, answer) => {
      const sent: SentItem[] = []
      const adapter = new AiAdapter(ai, translation, {
        model: translator(sent, answer),
        interpolation: config.interpolation,
        pipePlurals: true,
        pipePluralCategories: config.output.pipePlurals === 'cldr',
        protectVueI18nSyntax: true,
      })
      const result = await runPipeline({ config, adapter, emitter, cwd: dir }, translateOptions)
      return { result, sent }
    },
    check: translateOptions => runPipeline({
      config,
      adapter: { name: 'none', capabilities: {}, resolve: () => { throw new Error('no adapter') } },
      emitter,
      cwd: dir,
    }, { check: true, ...translateOptions }),
  }
}

/** Project translated once into every locale */
async function translated(source: Record<string, string>, options: Parameters<typeof project>[1] = {}): Promise<Project> {
  const p = project(source, options)
  const { result } = await p.translate()
  expect(result.failed).toBe(0)
  return p
}

const texts = (sent: SentItem[], locale: string): string[] => sent.filter(item => item.locale === locale).map(item => item.text).sort()

describe('hand-written locales: translate', () => {
  it('translates a new key and keeps a hand edit without retranslating it or counting it as pending', async () => {
    const p = await translated({ save: 'Speichern', open: 'Öffnen' })
    expect(p.values('en')).toEqual({ open: 'en Öffnen', save: 'en Speichern' })
    p.write('en', { open: 'en Öffnen', save: 'Save now' })

    expect(await p.check()).toMatchObject({ pending: 0, handWritten: ['en'] })

    p.source({ save: 'Speichern', open: 'Öffnen', close: 'Schließen' })
    expect(await p.check()).toMatchObject({ pending: 2 })
    const { result, sent } = await p.translate()

    expect(result).toMatchObject({ translated: 2, failed: 0, handWritten: ['en'] })
    expect(texts(sent, 'en')).toEqual(['Schließen'])
    expect(p.values('en')).toEqual({ close: 'en Schließen', open: 'en Öffnen', save: 'Save now' })
    const lock = await p.lock()
    expect(lock.entries['de::save::::']).toMatchObject({ targets: { en: hash('Save now') }, adopted: ['en'] })
    expect(await p.check()).toMatchObject({ pending: 0 })
  })

  it('keeps a hand-written value with foreign-script letters, which qa reports, and rejects a missing value with them', async () => {
    const p = await translated({ pear: 'Birne' })
    p.write('en', { pear: 'Pear 梨' })
    p.source({ pear: 'Birne', plum: 'Pflaume' })
    const { result, sent } = await p.translate({}, (item, locale) => locale === 'en' ? 'Plum 李' : `${locale} ${item.text}`)

    // No retries in this suite: the rejected value fails
    expect(result).toMatchObject({ failed: 1 })
    expect(result.errors).toEqual([expect.objectContaining({ locale: 'en', error: expect.stringContaining('script: letters of a script en does not use (李)') })])
    expect(texts(sent, 'en')).toEqual(['Pflaume'])
    expect(p.values('en')).toEqual({ pear: 'Pear 梨' })
    const cwd = process.cwd()
    process.chdir(p.dir)
    try {
      const qa = await createEngine(p.config).qa({ locales: ['en'] })
      expect(qa.findings.map(finding => `${finding.key} ${finding.check}`)).toEqual(['pear script'])
    }
    finally {
      process.chdir(cwd)
    }
  })

  it('retranslates a value that still equals its lock record when the source changes and keeps a value edited in the same change', async () => {
    const p = await translated({ save: 'Speichern', open: 'Öffnen' })
    p.source({ save: 'Jetzt speichern', open: 'Datei öffnen' })
    p.write('en', { open: 'Open the file', save: 'en Speichern' })

    const { result, sent } = await p.translate({ locales: ['en'] })

    expect(result.failed).toBe(0)
    expect(texts(sent, 'en')).toEqual(['Jetzt speichern'])
    expect(p.values('en')).toEqual({ open: 'Open the file', save: 'en Jetzt speichern' })
    expect(await p.check({ locales: ['en'] })).toMatchObject({ pending: 0 })
    expect(await p.check({ locales: ['cs'] })).toMatchObject({ pending: 2 })

    const rest = await p.translate()
    expect(texts(rest.sent, 'cs')).toEqual(['Datei öffnen', 'Jetzt speichern'])
    expect(texts(rest.sent, 'en')).toEqual([])
  })

  it('keeps values without a lock entry or lock target byte for byte, records a baseline and retranslates them after a source change', async () => {
    const p = project({ save: 'Speichern', open: 'Öffnen' })
    await p.translate({ locales: ['cs'] })
    p.source({ save: 'Speichern', open: 'Öffnen', close: 'Schließen' })
    p.write('en', { close: ' Close  it', save: 'Save · now' })

    const { result, sent } = await p.translate({ locales: ['en'] })

    expect(result.failed).toBe(0)
    expect(texts(sent, 'en')).toEqual(['Öffnen'])
    expect(p.values('en')).toEqual({ close: ' Close  it', open: 'en Öffnen', save: 'Save · now' })
    const lock = await p.lock()
    expect(lock.entries['de::save::::']).toMatchObject({ sourceHash: hash('Speichern'), targets: { en: hash('Save · now') } })
    expect(lock.entries['de::save::::']?.adopted).toBeUndefined()
    expect(lock.entries['de::close::::']).toMatchObject({ sourceHash: hash('Schließen'), targets: { en: hash(' Close  it') } })

    p.source({ save: 'Jetzt speichern', open: 'Öffnen', close: 'Alles schließen' })
    const changed = await p.translate({ locales: ['en'] })
    expect(texts(changed.sent, 'en')).toEqual(['Alles schließen', 'Jetzt speichern'])
  })

  it('leaves existing values with --force, with and without --locales', async () => {
    const p = await translated({ save: 'Speichern', open: 'Öffnen' })
    p.write('en', { open: 'en Öffnen', save: 'Save now' })
    const before = p.output('en')

    const all = await p.translate({ force: true })
    expect(texts(all.sent, 'en')).toEqual([])
    expect(texts(all.sent, 'cs')).toEqual(['Speichern', 'Öffnen'])
    expect(p.output('en')).toBe(before)

    const named = await p.translate({ force: true, includeAdopted: true, locales: ['en'] })
    expect(named.sent).toEqual([])
    expect(p.output('en')).toBe(before)
  })

  it('does not count a one-form count message as pending in the hand-written locale', async () => {
    const p = project({ selected: '{count} Dateien ausgewählt' }, { output: { pipePlurals: 'cldr', countVariables: [] } })
    await p.translate()
    expect(p.values('en').selected).toBe('en {count} Dateien ausgewählt')
    p.config.output = { ...p.config.output, countVariables: undefined }

    expect(await p.check({ locales: ['en'] })).toMatchObject({ pending: 0 })
    expect(await p.check()).toMatchObject({ pending: 1, countPending: 1 })
    const { sent } = await p.translate()
    expect(texts(sent, 'en')).toEqual([])
    expect(texts(sent, 'cs')).toEqual(['<x id="1">count</x> Dateien ausgewählt'])
  })

  it('reads the hand-written values for the existing-translation count signal', async () => {
    const p = project({ selected: '{n} Dateien ausgewählt' }, { output: { pipePlurals: 'cldr', countVariables: [] } })
    await p.translate()
    expect(await p.check()).toMatchObject({ pending: 0 })

    p.write('en', { selected: '{n} file selected | {n} files selected' })

    expect(await p.check()).toMatchObject({ pending: 1, countPending: 1 })
    expect(await p.check({ locales: ['en'] })).toMatchObject({ pending: 0 })
  })

  it('makes the other locales pending when a hand edit lands together with a source change', async () => {
    const p = await translated({ save: 'Speichern' })
    p.source({ save: 'Jetzt speichern' })
    p.write('en', { save: 'Save now' })

    await p.translate({ locales: ['en'] })

    const lock = await p.lock()
    expect(lock.entries['de::save::::']).toEqual({ sourceHash: hash('Jetzt speichern'), targets: { en: hash('Save now') }, adopted: ['en'] })
    expect(await p.check({ locales: ['cs'] })).toMatchObject({ pending: 1 })
  })

  it('writes nothing with --dry and --check, also no baseline', async () => {
    const p = project({ save: 'Speichern', open: 'Öffnen' })
    await p.translate({ locales: ['cs'] })
    p.write('en', { save: 'Save now' })
    const lockBefore = readFileSync(p.config.lockFile, 'utf8')
    const outputBefore = p.output('en')

    expect(await p.check()).toMatchObject({ pending: 1 })
    const dry = await p.translate({ dry: true })

    expect(dry.result).toMatchObject({ pending: 1 })
    expect(dry.sent).toEqual([])
    expect(readFileSync(p.config.lockFile, 'utf8')).toBe(lockBefore)
    expect(p.output('en')).toBe(outputBefore)
  })

  it('writes the baseline in a run with nothing to translate', async () => {
    const p = project({ save: 'Speichern' }, { targetLocales: ['en'] })
    p.write('en', { save: 'Save now' })

    const { result, sent } = await p.translate()

    expect(result).toMatchObject({ translated: 0, pending: 0 })
    expect(sent).toEqual([])
    expect(existsSync(p.config.lockFile)).toBe(true)
    expect((await p.lock()).entries['de::save::::']).toEqual({ sourceHash: hash('Speichern'), targets: { en: hash('Save now') } })
  })

  it('names the locale as hand-written in status and does not count a hand edit as drift', async () => {
    const p = await translated({ save: 'Speichern', open: 'Öffnen' })
    p.write('en', { open: 'en Öffnen', save: 'Save now' })
    p.write('cs', { open: 'cs Öffnen', save: 'Uložit teď' })

    vi.spyOn(process, 'cwd').mockReturnValue(p.dir)
    const status = await createEngine(p.config).status()

    expect(status.locales).toEqual([
      { locale: 'en', translated: 2, missing: 0, outdated: 0, drifted: 0, coverage: 100, handWritten: true },
      { locale: 'cs', translated: 1, missing: 0, outdated: 0, drifted: 1, coverage: 50 },
    ])
  })

  it('behaves as before without handWrittenLocales', async () => {
    const p = await translated({ save: 'Speichern' }, { handWrittenLocales: [] })
    p.write('en', { save: 'Save now' })

    const { result, sent } = await p.translate()

    expect(result.handWritten).toBeUndefined()
    expect(texts(sent, 'en')).toEqual(['Speichern'])
    expect(p.values('en')).toEqual({ save: 'en Speichern' })
  })
})

describe('hand-written locales: source moved by another locale', () => {
  it('keeps the hand-written value outdated when another locale is translated for the new source first', async () => {
    const p = await translated({ save: 'Speichern' })
    p.source({ save: 'Jetzt speichern' })

    await p.translate({ locales: ['cs'] })

    expect((await p.lock()).entries['de::save::::']).toEqual({
      sourceHash: hash('Jetzt speichern'),
      targets: { cs: hash('cs Jetzt speichern'), en: hash('en Speichern') },
      outdated: ['en'],
    })
    expect(await p.check({ locales: ['en'] })).toMatchObject({ pending: 1 })
    vi.spyOn(process, 'cwd').mockReturnValue(p.dir)
    expect((await createEngine(p.config).status({ locales: ['en'] })).locales[0]).toMatchObject({ outdated: 1, translated: 0 })

    const { sent } = await p.translate()
    expect(texts(sent, 'en')).toEqual(['Jetzt speichern'])
    expect(texts(sent, 'cs')).toEqual([])
    expect(p.values('en')).toEqual({ save: 'en Jetzt speichern' })
    expect((await p.lock()).entries['de::save::::']?.outdated).toBeUndefined()
    expect(await p.check()).toMatchObject({ pending: 0 })
  })

  it('retranslates the hand-written value after its batch failed while another locale succeeded', async () => {
    const p = await translated({ save: 'Speichern' })
    p.source({ save: 'Jetzt speichern' })

    const failed = await p.translate({}, (item, locale) => locale === 'en' ? '' : `${locale} ${item.text}`)
    expect(failed.result).toMatchObject({ failed: 1 })
    expect(p.values('en')).toEqual({ save: 'en Speichern' })

    const { sent } = await p.translate()
    expect(texts(sent, 'en')).toEqual(['Jetzt speichern'])
    expect(p.values('en')).toEqual({ save: 'en Jetzt speichern' })
  })

  it('keeps the hand-written value outdated when adopt moves the source hash for another locale', async () => {
    const p = await translated({ save: 'Speichern' })
    p.source({ save: 'Jetzt speichern' })
    p.write('cs', { save: 'Uložit teď' })
    vi.spyOn(process, 'cwd').mockReturnValue(p.dir)

    await createEngine(p.config).adopt({ locales: ['cs'] })

    expect((await p.lock()).entries['de::save::::']).toMatchObject({ sourceHash: hash('Jetzt speichern'), outdated: ['en'] })
    expect(await p.check({ locales: ['en'] })).toMatchObject({ pending: 1 })
    expect(await p.check({ locales: ['cs'] })).toMatchObject({ pending: 0 })
  })

  it('keeps a hand edit made after another locale moved the source hash', async () => {
    const p = await translated({ save: 'Speichern' })
    p.source({ save: 'Jetzt speichern' })
    await p.translate({ locales: ['cs'] })
    p.write('en', { save: 'Save now' })

    expect(await p.check({ locales: ['en'] })).toMatchObject({ pending: 0 })
    const { sent } = await p.translate()

    expect(sent).toEqual([])
    expect(p.values('en')).toEqual({ save: 'Save now' })
    expect((await p.lock()).entries['de::save::::']).toEqual({
      sourceHash: hash('Jetzt speichern'),
      targets: { cs: hash('cs Jetzt speichern'), en: hash('Save now') },
      adopted: ['en'],
    })
  })

  it('treats an outdated value like a missing one after the locale is removed from the list', async () => {
    const p = await translated({ save: 'Speichern' })
    p.source({ save: 'Jetzt speichern' })
    await p.translate({ locales: ['cs'] })
    p.config.handWrittenLocales = []

    expect(await p.check({ locales: ['en'] })).toMatchObject({ pending: 1 })
    const { sent } = await p.translate()
    expect(texts(sent, 'en')).toEqual(['Jetzt speichern'])
  })
})

describe('hand-written locales: keys not in the source', () => {
  it('keeps them in the hand-written file in key order and removes them with --prune', async () => {
    const p = await translated({ save: 'Speichern' })
    p.write('en', { legacy: { title: 'Old title' }, save: 'en Speichern', zz: 'Last' })
    p.write('cs', { legacy: { title: 'Starý' }, save: 'cs Speichern' })
    p.source({ save: 'Speichern', open: 'Öffnen' })

    await p.translate()

    expect(p.output('en')).toBe(`${JSON.stringify({ legacy: { title: 'Old title' }, open: 'en Öffnen', save: 'en Speichern', zz: 'Last' }, null, 2)}\n`)
    expect(p.values('cs')).toEqual({ open: 'cs Öffnen', save: 'cs Speichern' })

    const pruned = await p.translate({ prune: true })
    expect(pruned.sent).toEqual([])
    expect(p.output('en')).toBe(`${JSON.stringify({ open: 'en Öffnen', save: 'en Speichern' }, null, 2)}\n`)
  })
})

describe('hand-written locales: values the parser cannot map', () => {
  const pluralSource = { files: { $one: '{count} Datei', $other: '{count} Dateien' }, save: 'Speichern' }

  function pluralProject(fillPluralForms: boolean): Project {
    const p = project({}, { targetLocales: ['pl', 'cs'], handWrittenLocales: ['pl'] })
    p.config.translation = { ...translation, fillPluralForms }
    writeFileSync(join(p.dir, 'de.json'), JSON.stringify(pluralSource))
    return p
  }

  function writeRaw(p: Project, locale: string, content: Record<string, unknown>): string {
    mkdirSync(join(p.dir, 'output'), { recursive: true })
    const raw = `${JSON.stringify(content, null, 2)}\n`
    writeFileSync(join(p.dir, 'output', `${locale}.json`), raw)
    return raw
  }

  it.each([false, true])('keeps plural values with an unexpected number of forms byte-exact (fillPluralForms %s)', async (fillPluralForms) => {
    const p = pluralProject(fillPluralForms)
    const three = writeRaw(p, 'pl', { files: '{count} plik | {count} pliki | {count} plików', save: 'Zapisz' })

    expect(await p.check({ locales: ['pl'] })).toMatchObject({ pending: 0 })
    const { sent } = await p.translate()
    expect(texts(sent, 'pl')).toEqual([])
    expect(p.output('pl')).toBe(three)
    expect((await p.lock()).entries['de::files::one::']?.targets.pl).toBe(hash('{count} plik | {count} pliki | {count} plików'))

    const one = writeRaw(p, 'pl', { files: 'tylko {count}', save: 'Zapisz' })
    const again = await p.translate()
    expect(texts(again.sent, 'pl')).toEqual([])
    expect(p.output('pl')).toBe(one)

    vi.spyOn(process, 'cwd').mockReturnValue(p.dir)
    const engine = createEngine(p.config)
    expect((await engine.status({ locales: ['pl'] })).locales[0]).toMatchObject({ missing: 0, outdated: 0 })
    const qa = await engine.qa({ locales: ['pl'] })
    expect(qa.missing.pl).toBe(0)
    expect(qa.findings.filter(finding => finding.check === 'pipe-plurals')).toEqual([
      expect.objectContaining({ key: 'files', target: 'tylko {count}', message: expect.stringMatching(/got 1$/) }),
    ])
  })

  it('reports a 3-form value against a 2-form source in qa', async () => {
    const p = pluralProject(false)
    writeRaw(p, 'pl', { files: '{count} plik | {count} pliki | {count} plików', save: 'Zapisz' })
    vi.spyOn(process, 'cwd').mockReturnValue(p.dir)
    const qa = await createEngine(p.config).qa({ locales: ['pl'] })
    expect(qa.findings.filter(finding => finding.check === 'pipe-plurals')).toEqual([
      expect.objectContaining({ key: 'files', message: 'expected 2 plural form(s), got 3' }),
    ])
  })

  it('still replaces such a value in a locale that is not hand-written', async () => {
    const p = pluralProject(false)
    writeRaw(p, 'cs', { files: 'jen {count}', save: 'Uložit' })
    const { sent } = await p.translate({ locales: ['cs'] })
    expect(texts(sent, 'cs').length).toBeGreaterThan(0)
    expect(p.values('cs').files).not.toBe('jen {count}')
  })

  it('stops instead of rewriting a hand-written file that is not valid JSON', async () => {
    const p = await translated({ save: 'Speichern' })
    writeFileSync(join(p.dir, 'output', 'en.json'), '{ "save": "Save", }')
    await expect(p.translate()).rejects.toThrow(/en\.json is not valid JSON/)
    expect(p.output('en')).toBe('{ "save": "Save", }')
  })

  it('keeps a number, null and a string in place of variants byte-exact', async () => {
    const p = project({}, { targetLocales: ['en', 'cs'] })
    writeFileSync(join(p.dir, 'de.json'), JSON.stringify({ count: 'Anzahl', empty: 'Leer', greeting: { $value: 'Hallo', $male: 'Lieber', $female: 'Liebe' } }))
    const raw = writeRaw(p, 'en', { count: 42, empty: null, greeting: 'Dear', 'greeting.female': ['x'] })

    const { sent } = await p.translate()
    expect(texts(sent, 'en')).toEqual([])
    expect(p.output('en')).toBe(raw)
    expect(await p.check({ locales: ['en'] })).toMatchObject({ pending: 0 })
  })
})

describe('hand-written locales: review', () => {
  function reviewer(p: Project, responses: ScriptedResponse[], ai: AiConfig = p.ai): { adapter: AiAdapter; reviewModel: MockLanguageModelV4 } {
    const reviewModel = scriptedModel(responses)
    const adapter = new AiAdapter(ai, translation, { model: scriptedModel([]), reviewModel, interpolation: p.config.interpolation })
    return { adapter, reviewModel }
  }
  const reviewed = (model: MockLanguageModelV4): string[] => model.doGenerateCalls.map(call => ReviewPayloadSchema.parse(JSON.parse(userText(call.prompt))).targetLanguage.code)

  it('sends no value of the locale in a default review and reports skipped.handWritten', async () => {
    const glossary = { en: { Datei: 'file' }, cs: { Datei: 'soubor' } }
    const p = await translated({ save: 'Datei speichern' }, { ai: { glossary } })
    p.write('en', { save: 'Save document' })
    const { adapter, reviewModel } = reviewer(p, [{ json: { corrections: [] } }])

    const result = await runReview({ config: p.config, adapter, emitter, cwd: p.dir })

    expect(result.locales[0]).toMatchObject({ locale: 'en', selected: 1, toReview: 0, reviewed: 0, skipped: { handWritten: 1 } })
    expect(result.locales[1]).toMatchObject({ locale: 'cs', selected: 1, reviewed: 1 })
    expect(result.locales[1]?.skipped.handWritten).toBeUndefined()
    expect(reviewed(reviewModel)).toEqual(['cs'])
    expect(p.values('en')).toEqual({ save: 'Save document' })
  })

  it('sends no value with --locales and --checks inconsistent', async () => {
    const keys = ['a', 'b', 'c', 'd', 'e']
    const p = await translated(Object.fromEntries(keys.map(key => [key, 'Änderungen speichern'])), { targetLocales: ['en'] })
    p.write('en', { a: 'Save changes', b: 'Save changes', c: 'Save changes', d: 'Save changes', e: 'Store edits' })
    const { adapter, reviewModel } = reviewer(p, [])

    const result = await runReview({ config: p.config, adapter, emitter, cwd: p.dir }, { locales: ['en'], checks: ['inconsistent'] })

    expect(result.locales[0]).toMatchObject({ locale: 'en', selected: 1, toReview: 0, skipped: { handWritten: 1 } })
    expect(reviewModel.doGenerateCalls).toHaveLength(0)
  })

  it.each([['flagged' as const], [true]])('does not send the values of the locale to the review inside translate (review: %s)', async (review) => {
    const glossary = { en: { Datei: 'file' }, cs: { Datei: 'soubor' } }
    const p = project({ save: 'Datei speichern' }, { ai: { glossary, review } })
    const reviewModel = scriptedModel([{ json: { corrections: [] } }])
    const sent: SentItem[] = []
    const adapter = new AiAdapter(p.ai, translation, {
      model: translator(sent, (_item, locale) => locale === 'en' ? 'Save document' : 'Uložit dokument'),
      reviewModel,
      interpolation: p.config.interpolation,
    })

    const result = await runPipeline({ config: p.config, adapter, emitter, cwd: p.dir })

    expect(result.failed).toBe(0)
    expect(texts(sent, 'en')).toEqual(['Datei speichern'])
    expect(reviewed(reviewModel)).toEqual(['cs'])
    expect(result.reviewFlagged?.en).toBeUndefined()
  })
})
