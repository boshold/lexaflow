import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MockLanguageModelV4 } from 'ai/test'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { AiAdapter } from '../../src/adapters/ai/adapter.js'
import { AiConfigSchema } from '../../src/adapters/ai/schema.js'
import { runPipeline } from '../../src/core/engine.js'
import { runReview } from '../../src/core/review.js'
import { VueI18nEmitter } from '../../src/emitters/vue-i18n.js'
import { hash } from '../../src/lock/hasher.js'
import { LockManager, withTranslations } from '../../src/lock/manager.js'
import type { LexaflowConfig, OutputConfig } from '../../src/types/config.js'
import type { TranslateResult } from '../../src/types/engine.js'
import { outputItems } from '../unit/adapters/ai/forms.js'
import { scriptedModel } from '../unit/adapters/ai/mock-model.js'
import type { ScriptedResponse } from '../unit/adapters/ai/mock-model.js'

const testDirs: string[] = []

afterEach(() => {
  for (const dir of testDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const translation = { concurrency: 1, retries: 0, failureMode: 'continue' } as const
const emitter = new VueI18nEmitter({ namespaceMode: 'merge' })

const PayloadSchema = z.object({
  targetLanguage: z.object({ code: z.string() }),
  items: z.array(z.object({ id: z.string(), text: z.string(), pipeForms: z.number().optional(), pipeCategories: z.string().optional() })),
})
type PayloadItem = z.infer<typeof PayloadSchema>['items'][number]

/** Model that answers each item with `answer(item, locale)` and records the items */
function model(answer: (item: PayloadItem, locale: string) => string, seen: Array<PayloadItem & { locale: string }> = []): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    provider: 'mock-provider',
    modelId: 'mock-model',
    doGenerate: async (options) => {
      const text = options.prompt
        .filter(message => message.role === 'user')
        .flatMap(message => message.content)
        .flatMap(part => part.type === 'text' ? [part.text] : [])
        .join('')
      const payload = PayloadSchema.parse(JSON.parse(text))
      const locale = payload.targetLanguage.code
      seen.push(...payload.items.map(item => ({ ...item, locale })))
      return {
        content: [{ type: 'text', text: JSON.stringify({ items: outputItems(payload.items, item => answer(item, locale)) }) }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } },
        response: { modelId: 'mock-model' },
        warnings: [],
      }
    },
  })
}

/** One form per requested category, `<category> <text>`; one form for items without pipeForms */
function perCategory(item: PayloadItem, locale: string): string {
  const categories = item.pipeCategories?.split(' | ') ?? [locale]
  return categories.map(category => `${category} ${item.text}`).join(' | ')
}

interface Project {
  dir: string
  config: LexaflowConfig
  values(locale: string): Record<string, string>
  output(locale: string): string
  translate(answer: (item: PayloadItem, locale: string) => string, options?: Parameters<typeof runPipeline>[1]): Promise<TranslateResult>
}

function project(
  source: Record<string, string>,
  targetLocales: string[],
  output: Partial<OutputConfig> = {},
  glossary: Record<string, Record<string, string>> = {},
): Project {
  const dir = mkdtempSync(join(tmpdir(), 'lexaflow-count-'))
  testDirs.push(dir)
  writeFileSync(join(dir, 'de.json'), JSON.stringify(source))
  const ai = AiConfigSchema.parse({ provider: 'google', apiKey: 'not-a-real-key', review: false, batchSize: 20, glossary })
  const config: LexaflowConfig = {
    sourceLocale: 'de',
    targetLocales,
    sourceFiles: ['de.json'],
    outputFormat: 'vue-i18n',
    outputDir: join(dir, 'output'),
    lockFile: join(dir, '.lexaflow-lock.json'),
    interpolation: { prefix: '{', suffix: '}' },
    contextSeparator: ' > ',
    output: { namespaceMode: 'merge', indent: 2, sortKeys: true, flatKeys: false, pipePlurals: 'cldr', ...output },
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
  return {
    dir,
    config,
    output: outputFile,
    values: locale => z.record(z.string(), z.string()).parse(JSON.parse(outputFile(locale))),
    translate: (answer, options) => runPipeline({
      config,
      adapter: new AiAdapter(ai, translation, { model: model(answer), interpolation: config.interpolation, pipePlurals: true, pipePluralCategories: true, protectVueI18nSyntax: true }),
      emitter,
      cwd: dir,
    }, options),
  }
}

describe('count messages: target plural forms', () => {
  it('gives a one-form source with a count variable the plural forms of each target locale', async () => {
    const p = project({ selected: '{count} Dateien ausgewählt' }, ['en', 'cs', 'ja'])

    const result = await p.translate(perCategory)

    expect(result.failed).toBe(0)
    expect(p.values('en').selected).toBe('one {count} Dateien ausgewählt | other {count} Dateien ausgewählt')
    expect(p.values('cs').selected.split(' | ').map(form => form.split(' ')[0])).toEqual(['one', 'few', 'other'])
    expect(p.values('ja').selected).toBe('ja {count} Dateien ausgewählt')
  })

  it('gives decimal-only categories their own form with pluralDecimals cldr', async () => {
    const p = project({ selected: '{count} Dateien ausgewählt' }, ['cs'], { pluralDecimals: 'cldr' })

    await p.translate(perCategory)

    expect(p.values('cs').selected.split(' | ').map(form => form.split(' ')[0])).toEqual(['one', 'few', 'many', 'other'])
  })

  it('uses output.pluralForms for a one-form source', async () => {
    const p = project({ selected: '{count} Dateien ausgewählt' }, ['cs', 'ro'], { pluralForms: { cs: ['one', 'few', 'many', 'other'], ro: ['one', 'other'] } })

    await p.translate(perCategory)

    expect(p.values('cs').selected.split(' | ')).toHaveLength(4)
    expect(p.values('ro').selected.split(' | ')).toHaveLength(2)
  })

  it('writes equal forms as one form and keeps different forms', async () => {
    const p = project({ selected: '{count} Dateien ausgewählt', total: 'Gesamt: {count}' }, ['cs'])

    await p.translate(item => item.text.startsWith('Gesamt')
      ? Array.from({ length: item.pipeForms ?? 1 }, () => 'Celkem: <x id="1">count</x>').join(' | ')
      : perCategory(item, 'cs'))

    expect(p.values('cs')).toEqual({
      selected: 'one {count} Dateien ausgewählt | few {count} Dateien ausgewählt | other {count} Dateien ausgewählt',
      total: 'Celkem: {count}',
    })
  })

  it('keeps the leading and trailing whitespace of a collapsed value', async () => {
    const p = project({ trailing: 'Anhänge: {count} ', leading: ' {count} Anhänge' }, ['cs'])

    await p.translate((item) => {
      const form = item.text.startsWith(' ') ? ' <x id="1">count</x> přílohy' : 'Přílohy: <x id="1">count</x> '
      return Array.from({ length: item.pipeForms ?? 1 }, () => form).join(' | ')
    })

    expect(p.values('cs')).toEqual({ trailing: 'Přílohy: {count} ', leading: ' {count} přílohy' })
  })

  it('rejects a pipe for a one-form source without a count variable', async () => {
    const p = project({ named: 'Hallo {name}' }, ['en'])

    const result = await p.translate(item => `Hello ${item.text.slice('Hallo '.length)} | Hellos`)

    expect(result.failed).toBe(1)
    expect(result.errors[0]?.error).toContain('source is not a plural')
  })

  it('rejects a translation with fewer forms than requested', async () => {
    const p = project({ selected: '{count} Dateien ausgewählt' }, ['cs'])

    const result = await p.translate(item => `${item.text} | ${item.text}`)

    expect(result.failed).toBe(1)
    expect(result.errors[0]?.error).toContain('category other missing; return one forms entry for each category (one | few | other)')
  })

  it('writes the source locale output of a one-form source unchanged', async () => {
    const p = project({ selected: '{count} Dateien ausgewählt' }, ['cs'])

    await p.translate(perCategory)

    expect(p.output('de')).toBe(`${JSON.stringify({ selected: '{count} Dateien ausgewählt' }, null, 2)}\n`)
  })
})

describe('count messages: review', () => {
  function reviewer(p: Project, responses: ScriptedResponse[]): AiAdapter {
    const ai = AiConfigSchema.parse({ provider: 'google', apiKey: 'not-a-real-key', review: false, batchSize: 20, glossary: p.config.ai?.glossary })
    return new AiAdapter(ai, translation, {
      model: scriptedModel([]),
      reviewModel: scriptedModel(responses),
      interpolation: p.config.interpolation,
      pipePlurals: true,
      pipePluralCategories: true,
      protectVueI18nSyntax: true,
    })
  }
  const correction = (forms: Array<{ category: string; text: string }>): ScriptedResponse => ({ json: { corrections: [{ id: '1', text: '', forms, reason: 'Glossary term' }] } })
  const cldr = (texts: string[]): Array<{ category: string; text: string }> => texts.map((text, index) => ({ category: ['one', 'few', 'other'][index] ?? 'other', text }))
  const collapsed = (item: PayloadItem): string => Array.from({ length: item.pipeForms ?? 1 }, () => '<x id="1">count</x> položek vybráno').join(' | ')

  it('corrects a collapsed value with one form', async () => {
    const p = project({ selected: '{count} Datei ausgewählt' }, ['cs'], {}, { cs: { Datei: 'soubor' } })
    await p.translate(collapsed)
    expect(p.values('cs').selected).toBe('{count} položek vybráno')

    const result = await runReview({ config: p.config, adapter: reviewer(p, [correction([{ category: 'other', text: '<x id="1">count</x> souborů vybráno' }])]), emitter, cwd: p.dir })

    expect(result.locales[0]).toMatchObject({ reviewed: 1, corrected: 1, dropped: 0 })
    expect(p.values('cs').selected).toBe('{count} souborů vybráno')
  })

  it.each([
    ['one entry with a category other than other', [{ category: 'one', text: '<x id="1">count</x> soubor vybrán' }]],
    ['a piped text instead of forms', []],
  ])('drops a correction of a count message with %s', async (_case, forms) => {
    const p = project({ selected: '{count} Datei ausgewählt' }, ['cs'], {}, { cs: { Datei: 'soubor' } })
    await p.translate(collapsed)
    const response: ScriptedResponse = { json: { corrections: [{ id: '1', text: '<x id="1">count</x> soubor | <x id="1">count</x> soubory | <x id="1">count</x> souborů', forms, reason: 'Glossary term' }] } }

    const result = await runReview({ config: p.config, adapter: reviewer(p, [response]), emitter, cwd: p.dir })

    expect(result.locales[0]).toMatchObject({ reviewed: 1, corrected: 0, dropped: 1 })
    expect(p.values('cs').selected).toBe('{count} položek vybráno')
  })

  it('reviews a plural-forms finding with checks plural-forms', async () => {
    const p = project({ saved: 'Fertig. {count} Datei gespeichert. | Fertig. {count} Dateien gespeichert.' }, ['en'])
    await p.translate(() => 'Done. <x id="1">count</x> file saved. | <x id="1">count</x> files saved.')
    const adapter = reviewer(p, [correction([{ category: 'one', text: 'Done. <x id="1">count</x> file saved.' }, { category: 'other', text: 'Done. <x id="1">count</x> files saved.' }])])
    const reviewModel = z.instanceof(MockLanguageModelV4).parse(Reflect.get(adapter, 'reviewModel'))

    const result = await runReview({ config: p.config, adapter, emitter, cwd: p.dir }, { checks: ['plural-forms'] })

    expect(result.locales[0]).toMatchObject({ selected: 1, corrected: 1, dropped: 0 })
    expect(JSON.stringify(reviewModel.doGenerateCalls[0]!.prompt)).toContain('plural-forms: form 2 (other) has fewer sentences than form 1 (one)')
    expect(p.values('en').saved).toBe('Done. {count} file saved. | Done. {count} files saved.')
  })

  it('corrects a collapsed value with the full set and collapses equal forms', async () => {
    const p = project({ selected: '{count} Datei ausgewählt', other: 'Datei {count}' }, ['cs'], {}, { cs: { Datei: 'soubor' } })
    await p.translate(collapsed)
    const full = '<x id="1">count</x> soubor vybrán | <x id="1">count</x> soubory vybrány | <x id="1">count</x> souborů vybráno'

    const result = await runReview({ config: p.config, adapter: reviewer(p, [{ json: { corrections: [
      { id: '1', text: '', forms: cldr(full.split(' | ')), reason: 'Glossary term' },
      { id: '2', text: '', forms: cldr(['soubor <x id="1">count</x>', 'soubor <x id="1">count</x>', 'soubor <x id="1">count</x>']).reverse(), reason: 'Glossary term' },
    ] } }]), emitter, cwd: p.dir })

    expect(result.locales[0]).toMatchObject({ reviewed: 2, corrected: 2, dropped: 0 })
    expect(p.values('cs')).toEqual({
      selected: '{count} soubor vybrán | {count} soubory vybrány | {count} souborů vybráno',
      other: 'soubor {count}',
    })
  })
})

describe('count messages: lock version 6 and pending values', () => {
  async function check(p: Project, options: Parameters<typeof runPipeline>[1] = {}): Promise<TranslateResult> {
    return runPipeline({ config: p.config, adapter: { name: 'none', capabilities: {}, resolve: () => { throw new Error('no adapter') } }, emitter, cwd: p.dir }, { check: true, ...options })
  }
  const lockEntry = (p: Project, id = 'de::selected::::'): unknown => z.object({ entries: z.record(z.string(), z.unknown()) }).parse(JSON.parse(readFileSync(p.config.lockFile, 'utf8'))).entries[id]
  const oneForm = (item: PayloadItem): string => item.text === 'Speichern' ? 'Uložit' : item.text.replace('Dateien ausgewählt', 'vybráno')

  /** Project translated without count messages, like 0.5.0: one form in every locale */
  async function upgraded(targetLocales: string[]): Promise<Project> {
    const p = project({ selected: '{count} Dateien ausgewählt', save: 'Speichern' }, targetLocales, { countVariables: [] })
    expect((await p.translate(oneForm)).failed).toBe(0)
    p.config.output = { ...p.config.output, countVariables: undefined }
    return p
  }

  it('reports values written without plural forms as pending once and marks the locale after translating', async () => {
    const p = await upgraded(['cs'])
    expect(p.values('cs').selected).toBe('{count} vybráno')

    expect(await check(p)).toMatchObject({ pending: 1, countPending: 1 })
    expect(await check(p, { keys: 'save' })).toMatchObject({ pending: 0 })

    const result = await p.translate(perCategory)
    expect(result).toMatchObject({ translated: 1, failed: 0 })
    expect(p.values('cs').selected.split(' | ')).toHaveLength(3)
    expect(lockEntry(p)).toMatchObject({ count: ['cs'] })
    expect(await check(p)).toMatchObject({ pending: 0 })
    expect((await check(p)).countPending).toBeUndefined()
  })

  it('applies --keys to count messages that need plural forms', async () => {
    const p = project({ selected: '{count} Dateien ausgewählt', removed: '{count} Dateien entfernt', save: 'Speichern' }, ['cs'], { countVariables: [] })
    await p.translate(item => item.text === 'Speichern' ? 'Uložit' : item.text.replace('Dateien ausgewählt', 'vybráno').replace('Dateien entfernt', 'odebráno'))
    p.config.output = { ...p.config.output, countVariables: undefined }

    expect(await check(p)).toMatchObject({ pending: 2, countPending: 2 })
    expect(await check(p, { keys: 'selected' })).toMatchObject({ pending: 1, countPending: 1 })
    expect(await check(p, { keys: 'save' })).toMatchObject({ pending: 0 })

    await p.translate(perCategory, { keys: 'selected' })
    expect(p.values('cs').selected.split(' | ')).toHaveLength(3)
    expect(p.values('cs').removed).toBe('{count} odebráno')
    expect(await check(p)).toMatchObject({ pending: 1, countPending: 1 })
  })

  it('marks a collapsed translation, so it is not pending again', async () => {
    const p = await upgraded(['cs'])

    await p.translate(item => Array.from({ length: item.pipeForms ?? 1 }, () => '<x id="1">count</x> vybráno').join(' | '))

    expect(p.values('cs').selected).toBe('{count} vybráno')
    expect(lockEntry(p)).toMatchObject({ count: ['cs'] })
    expect(await check(p)).toMatchObject({ pending: 0 })
  })

  it('marks only the translated locales with --locales', async () => {
    const p = await upgraded(['cs', 'sk'])

    await p.translate(perCategory, { locales: ['cs'] })

    expect(lockEntry(p)).toMatchObject({ count: ['cs'] })
    expect(await check(p)).toMatchObject({ pending: 1, countPending: 1 })
    expect(await check(p, { locales: ['sk'] })).toMatchObject({ pending: 1 })
  })

  it('keeps an adopted value and does not report it as pending', async () => {
    const p = await upgraded(['cs'])
    const manager = new LockManager(p.config.lockFile)
    const lock = await manager.read()
    lock.entries['de::selected::::'] = { ...lock.entries['de::selected::::']!, adopted: ['cs'] }
    await manager.write(lock)
    const before = p.output('cs')

    expect(await check(p)).toMatchObject({ pending: 0 })
    await p.translate(perCategory)
    expect(p.output('cs')).toBe(before)
  })

  it('does not report a value that already has the full set and marks it on the next write', async () => {
    const p = await upgraded(['cs'])
    const full = '{count} soubor | {count} soubory | {count} souborů'
    writeFileSync(join(p.dir, 'output', 'cs.json'), `${JSON.stringify({ save: 'Uložit', selected: full }, null, 2)}\n`)
    const manager = new LockManager(p.config.lockFile)
    const lock = await manager.read()
    lock.entries['de::selected::::'] = withTranslations(lock.entries['de::selected::::'], hash('{count} Dateien ausgewählt'), { cs: hash(full) })
    await manager.write(lock)
    expect(lockEntry(p)).not.toHaveProperty('count')
    expect(await check(p)).toMatchObject({ pending: 0 })

    writeFileSync(join(p.dir, 'de.json'), JSON.stringify({ selected: '{count} Dateien ausgewählt', save: 'Speichern', close: 'Schließen' }))
    await p.translate(() => 'Zavřít')

    expect(lockEntry(p)).toMatchObject({ count: ['cs'] })
  })
})
