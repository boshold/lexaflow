import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createI18n } from 'vue-i18n'
import { z } from 'zod'
import { runGroupedPipeline } from '../../src/core/grouped-pipeline.js'
import { createGroupedQaService } from '../../src/core/grouped-qa.js'
import { createGroupedInspectionServices } from '../../src/core/grouped-status.js'
import { pluralRulesFor } from '../../src/plural-rules.js'
import { splitPipePluralForms } from '../../src/core/tokenizer.js'
import type { TranslationAdapter } from '../../src/types/adapter.js'

const directories: string[] = []
afterEach(async () => { for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true }) })

const counts = [0, 1, 2, 5, 22, 1.5]
const Messages = z.record(z.string(), z.string())

/** Drops edge spaces like a model would; pipe items get one form per category. */
const adapter = (): TranslationAdapter => ({
  name: 'fake', checkStatus: vi.fn(async () => ({ available: true })), validateConfig: vi.fn(),
  translateBatch: vi.fn<TranslationAdapter['translateBatch']>(async request => ({ translations: request.texts.map(text => ({ id: text.id,
    translatedValue: text.pipePluralCategories && text.pluralForm === undefined && text.pipePluralCategories.length > 1
      ? text.pipePluralCategories.map(category => `${request.targetLocale} ${category} ${text.value.trim()}`).join(' | ')
      : `${request.targetLocale} ${text.value.trim()}` })) })),
})

async function run(source: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
  const cwd = await mkdtemp(resolve('.plural-edges-'))
  directories.push(cwd)
  await writeFile(join(cwd, 'source.json'), JSON.stringify(source))
  const config = { sourceLocale: 'de', targetLocales: ['cs', 'en'], sourceFiles: ['source.json'], outputDir: 'out', outputFormat: 'vue-i18n',
    adapter: 'fake', interpolation: { prefix: '{', suffix: '}' }, output: { pipePlurals: 'cldr' }, ...overrides }
  const context = { cwd, config, sources: [{ file: 'source.json', namespace: '' }] }
  const result = await runGroupedPipeline({ ...context, createAdapter: adapter })
  const read = async (locale: string) => Messages.parse(JSON.parse(await readFile(join(cwd, `out/${locale}.json`), 'utf8')))
  return { cwd, context, result, read }
}

function render(locale: string, messages: Record<string, string>, key: string, decimals: 'last' | 'cldr' = 'last'): string[] {
  const i18n = createI18n({ legacy: false, locale, messages: { [locale]: messages }, pluralRules: pluralRulesFor([locale], undefined, { mode: 'cldr', decimals }),
    missingWarn: false, fallbackWarn: false })
  try { return counts.map(count => i18n.global.t(key, count)) } finally { i18n.dispose() }
}

describe('edge whitespace of plural forms', () => {
  for (const decimals of ['last', 'cldr'] as const) {
    it(`keeps a trailing space in every rendered form (${decimals})`, async () => {
      const f = await run({ label: { $one: 'Anhang: ', $other: 'Anhänge: ' } }, { output: { pipePlurals: 'cldr', pluralDecimals: decimals } })
      expect(f.result).toMatchObject({ failed: 0 })
      const en = await f.read('en')
      expect(en.label).toBe("en Anhang:{' '} | en Anhänge: ")
      expect(render('en', en, 'label', decimals)).toEqual(['en Anhänge: ', 'en Anhang: ', 'en Anhänge: ', 'en Anhänge: ', 'en Anhänge: ', 'en Anhänge: '])
      expect(render('cs', await f.read('cs'), 'label', decimals).every(text => /^cs Anh.+: $/.test(text))).toBe(true)
      expect(render('de', await f.read('de'), 'label', decimals)).toEqual(['Anhänge: ', 'Anhang: ', 'Anhänge: ', 'Anhänge: ', 'Anhänge: ', 'Anhänge: '])
    })
  }

  it('keeps a leading space in every rendered form', async () => {
    const f = await run({ label: { $one: ' Datei', $other: ' Dateien' } })
    const en = await f.read('en')
    expect(en.label).toBe(" en Datei | {' '}en Dateien")
    expect(render('en', en, 'label')).toEqual([' en Dateien', ' en Datei', ' en Dateien', ' en Dateien', ' en Dateien', ' en Dateien'])
  })

  it('writes messages without edge whitespace unchanged', async () => {
    const f = await run({ label: { $one: 'Datei', $other: 'Dateien' }, count: '{count} Dateien' })
    expect((await f.read('en')).label).toBe('en Datei | en Dateien')
    expect((await f.read('en')).count).toBe('en one {count} Dateien | en other {count} Dateien')
    expect((await f.read('de')).label).toBe('Datei | Dateien')
  })

  it('gives each expanded form of a one-form count source its edge spaces', async () => {
    const f = await run({ count: '{count} Anhänge: ' })
    const en = await f.read('en')
    expect(en.count).toBe("en one {count} Anhänge:{' '} | en other {count} Anhänge: ")
    expect(render('en', en, 'count').every(text => text.endsWith('Anhänge: '))).toBe(true)
  })

  it('keeps a space literal written at an inner edge of a pipe source in translated forms', async () => {
    const cwd = await mkdtemp(resolve('.plural-edges-'))
    directories.push(cwd)
    await writeFile(join(cwd, 'source.json'), JSON.stringify({ label: "Anhang:{' '} | Anhänge" }))
    const config = { sourceLocale: 'de', targetLocales: ['en'], sourceFiles: ['source.json'], outputDir: 'out', outputFormat: 'vue-i18n',
      adapter: 'fake', interpolation: { prefix: '{', suffix: '}' }, output: { pipePlurals: 'cldr' } }
    const values: string[] = []
    const dropping: TranslationAdapter = { name: 'fake', checkStatus: vi.fn(async () => ({ available: true })), validateConfig: vi.fn(),
      translateBatch: vi.fn<TranslationAdapter['translateBatch']>(async request => ({ translations: request.texts.map(text => {
        values.push(text.value)
        return { id: text.id, translatedValue: splitPipePluralForms(text.value).map(form => `en ${form.replace(/<x id="\d+">\{' +'\}<\/x>/g, '').trim()}`).join(' | ') }
      }) })) }
    expect(await runGroupedPipeline({ cwd, config, sources: [{ file: 'source.json', namespace: '' }], createAdapter: () => dropping })).toMatchObject({ translated: 1, failed: 0 })
    expect(values).toEqual([expect.stringContaining("{' '}")])
    const en = Messages.parse(JSON.parse(await readFile(join(cwd, 'out/en.json'), 'utf8')))
    expect(en.label).toBe("en Anhang:{' '} | en Anhänge")
    expect(render('en', en, 'label').slice(1, 3)).toEqual(['en Anhang: ', 'en Anhänge'])
  })

  it.each([
    ['count message with edge space', '{count} Anhänge: '],
    ['count message', '{count} Anhänge'],
    ['plain value with edge space', 'Anhänge: '],
  ])('writes a one-form source byte-identical to the source locale: %s', async (_name, value) => {
    const f = await run({ value })
    expect((await f.read('de')).value).toBe(value)
  })

  it('keeps i18next unchanged', async () => {
    const f = await run({ label: { $one: 'Anhang: ', $other: 'Anhänge: ' } }, { outputFormat: 'i18next', interpolation: { prefix: '{{', suffix: '}}' }, output: {} })
    expect(await f.read('de')).toEqual({ label_one: 'Anhang: ', label_other: 'Anhänge: ' })
    expect(Object.values(await f.read('en')).every(value => !value.includes("{' '}"))).toBe(true)
  })

  it('keeps edge spaces in pipePlurals source mode', async () => {
    const f = await run({ label: { $one: 'Anhang: ', $other: 'Anhänge: ' } }, { targetLocales: ['en'], output: { pipePlurals: 'source' } })
    const en = await f.read('en')
    expect(en.label).toBe("en Anhang:{' '} | en Anhänge: ")
    expect(render('en', en, 'label').slice(0, 2)).toEqual(['en Anhänge: ', 'en Anhang: '])
  })

  it('accepts a hand-written target with plain or literal edge spaces and warns about the plain one', async () => {
    const f = await run({ label: { $one: 'Anhang: ', $other: 'Anhänge: ' } }, { targetLocales: ['en'] })
    const services = createGroupedInspectionServices(f.context)
    const qa = createGroupedQaService(f.context)
    const edgeWarnings = (diagnostics: readonly { code: string }[]) => diagnostics.filter(diagnostic => diagnostic.code === 'MESSAGE_EDGE_WHITESPACE')
    for (const [value, warned] of [["Attachment:{' '} | Attachments: ", false], ['Attachment: | Attachments: ', true], ['Attachment:  | Attachments: ', true]] as const) {
      await writeFile(join(f.cwd, 'out/en.json'), JSON.stringify({ label: value }))
      const validated = await services.validate()
      expect(validated.isValid).toBe(true)
      expect(validated.warnings.some(warning => warning.rule === 'MESSAGE_EDGE_WHITESPACE')).toBe(warned)
      const status = await services.status()
      expect(status.locales[0]).toMatchObject({ invalid: 0 })
      const result = await qa()
      expect(result.findings.filter(finding => finding.check === 'literal')).toEqual([])
      expect(edgeWarnings([...status.diagnostics, ...result.diagnostics]).length > 0).toBe(warned)
      if (warned) expect(edgeWarnings(result.diagnostics)[0]).toMatchObject({ severity: 'warning', locale: 'en', key: 'label', message: expect.stringContaining('trimmed by vue-i18n at runtime') })
    }
  })

  it('combines a hinted count message without count variable: hand-written plain edges warn, translated forms keep the space', async () => {
    const cwd = await mkdtemp(resolve('.plural-edges-'))
    directories.push(cwd)
    await mkdir(join(cwd, 'out'))
    await writeFile(join(cwd, 'source.json'), JSON.stringify({ label: 'Anhänge: ' }))
    await writeFile(join(cwd, 'out/en.json'), JSON.stringify({ label: 'Attachment: | Attachments: ' }))
    const context = { cwd, sources: [{ file: 'source.json', namespace: '' }], config: { sourceLocale: 'de', targetLocales: ['en', 'fr'],
      sourceFiles: ['source.json'], outputDir: 'out', outputFormat: 'vue-i18n', adapter: 'fake', interpolation: { prefix: '{', suffix: '}' }, output: { pipePlurals: 'cldr' } } }
    expect(await runGroupedPipeline({ ...context, createAdapter: adapter })).toMatchObject({ translated: 1, failed: 0 })
    const read = async (locale: string) => Messages.parse(JSON.parse(await readFile(join(cwd, `out/${locale}.json`), 'utf8')))
    expect((await read('en')).label).toBe('Attachment: | Attachments: ')
    const fr = await read('fr')
    expect(fr.label).toBe("fr one Anhänge:{' '} | fr other Anhänge: ")
    expect(render('fr', fr, 'label').every(text => text.endsWith('Anhänge: '))).toBe(true)
    expect((await read('de')).label).toBe('Anhänge: ')
    const services = createGroupedInspectionServices(context)
    expect(await services.validate()).toMatchObject({ isValid: true })
    const warnings = (await services.status()).diagnostics.filter(diagnostic => diagnostic.code === 'MESSAGE_EDGE_WHITESPACE')
    expect(warnings).toEqual([expect.objectContaining({ locale: 'en', severity: 'warning', form: 0 })])
  })

  it('combines a hand-written two-form target with plain edge spaces and a translated target on a one-form source', async () => {
    const cwd = await mkdtemp(resolve('.plural-edges-'))
    directories.push(cwd)
    await mkdir(join(cwd, 'out'))
    await writeFile(join(cwd, 'source.json'), JSON.stringify({ count: '{count} Anhänge: ' }))
    await writeFile(join(cwd, 'out/en.json'), JSON.stringify({ count: '{count} attachment: | {count} attachments: ' }))
    const context = { cwd, sources: [{ file: 'source.json', namespace: '' }], config: { sourceLocale: 'de', targetLocales: ['en', 'fr'],
      sourceFiles: ['source.json'], outputDir: 'out', outputFormat: 'vue-i18n', adapter: 'fake', interpolation: { prefix: '{', suffix: '}' }, output: { pipePlurals: 'cldr' } } }
    expect(await runGroupedPipeline({ ...context, createAdapter: adapter })).toMatchObject({ translated: 1, failed: 0 })
    const read = async (locale: string) => Messages.parse(JSON.parse(await readFile(join(cwd, `out/${locale}.json`), 'utf8')))
    expect((await read('en')).count).toBe('{count} attachment: | {count} attachments: ')
    const fr = await read('fr')
    expect(fr.count).toBe("fr one {count} Anhänge:{' '} | fr other {count} Anhänge: ")
    expect(render('fr', fr, 'count').every(text => text.endsWith('Anhänge: '))).toBe(true)
    expect((await read('de')).count).toBe('{count} Anhänge: ')
    const services = createGroupedInspectionServices(context)
    expect(await services.validate()).toMatchObject({ isValid: true })
    const warnings = (await services.status()).diagnostics.filter(diagnostic => diagnostic.code === 'MESSAGE_EDGE_WHITESPACE')
    expect(warnings).toEqual([expect.objectContaining({ locale: 'en', severity: 'warning', form: 0 })])
  })
})
