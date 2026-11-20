import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { adoptGroupedOutputs } from '../../src/core/grouped-adopt.js'
import { runGroupedPipeline } from '../../src/core/grouped-pipeline.js'
import { createGroupedQaService } from '../../src/core/grouped-qa.js'
import { createGroupedInspectionServices, inspectGrouped } from '../../src/core/grouped-status.js'
import { parseGroupLock } from '../../src/lock/v8-codec.js'
import type { TranslateBatchRequest, TranslationAdapter } from '../../src/types/adapter.js'

const directories: string[] = []
afterEach(async () => { for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true }) })

const item = '["",["demo","item"]]'

async function fixture(source: unknown, outputs: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
  const cwd = await mkdtemp(resolve('.count-hints-'))
  directories.push(cwd)
  await mkdir(join(cwd, 'out'))
  await writeFile(join(cwd, 'source.json'), JSON.stringify(source))
  const write = async (locale: string, value: unknown) => writeFile(join(cwd, `out/${locale}.json`), JSON.stringify(value))
  for (const [locale, value] of Object.entries(outputs)) await write(locale, value)
  const config = { sourceLocale: 'de', targetLocales: ['cs', 'en', 'fr'], sourceFiles: ['source.json'], outputDir: 'out',
    outputFormat: 'vue-i18n', adapter: 'fake', output: { pipePlurals: 'cldr' }, ...overrides }
  const calls: TranslateBatchRequest[] = []
  const adapter: TranslationAdapter = {
    name: 'fake', checkStatus: vi.fn(async () => ({ available: true })), validateConfig: vi.fn(),
    translateBatch: vi.fn<TranslationAdapter['translateBatch']>(async (request) => {
      calls.push(request)
      return { translations: request.texts.map(text => ({ id: text.id, translatedValue: `${request.targetLocale} ${text.value}` })) }
    }),
  }
  const context = { cwd, config, sources: [{ file: 'source.json', namespace: '' }] }
  const services = createGroupedInspectionServices(context)
  const lockFile = join(cwd, '.lexaflow-lock.json')
  return {
    cwd, context, calls, write, services, qa: createGroupedQaService(context),
    pipeline: { ...context, createAdapter: () => adapter },
    lock: async () => parseGroupLock(await readFile(lockFile, 'utf8'), lockFile),
    read: async (locale: string) => JSON.parse(await readFile(join(cwd, `out/${locale}.json`), 'utf8')),
    groups: async () => (await inspectGrouped(context, 'lock-independent-validation')).snapshot.outputs.flatMap(output => output.groups),
  }
}

const source = { demo: { item: 'Anhänge' } }
const formErrors = <T extends { code: string }>(diagnostics: readonly T[]) => diagnostics.filter(diagnostic => diagnostic.code === 'MESSAGE_FORMS_INVALID')

describe('count messages from a plural written in a target', () => {
  it('accepts a full plural set on a one-form source without count variable in every command', async () => {
    const f = await fixture(source, { en: { demo: { item: 'Attachment | Attachments' } }, cs: { demo: { item: 'Přílohy' } } })
    const groups = await f.groups()
    expect(groups.filter(group => group.id === item).map(group => [group.locale, group.countMessage, group.render.targetForms, group.valid]))
      .toEqual([['cs', true, 3, true], ['en', true, 2, true], ['fr', true, 2, false]])

    expect(await f.services.validate()).toMatchObject({ isValid: true })
    const status = await f.services.status()
    expect(formErrors(status.diagnostics)).toEqual([])
    expect(status.locales).toEqual([
      expect.objectContaining({ locale: 'cs', invalid: 0, countPending: 1 }),
      expect.objectContaining({ locale: 'en', invalid: 0, countPending: 0 }),
      expect.objectContaining({ locale: 'fr', missing: 1 }),
    ])
    const qa = await f.qa()
    expect(qa.findings.filter(finding => finding.check === 'pipe-plurals')).toEqual([])
    expect(formErrors(qa.diagnostics)).toEqual([])
    expect(await runGroupedPipeline(f.pipeline, { check: true })).toMatchObject({ invalid: 0, pending: 3, countPending: 1 })

    expect(await adoptGroupedOutputs(f.context, { locales: ['cs', 'en'] })).toMatchObject({ invalid: 0, locales: [{ adopted: 1 }, { adopted: 1 }] })
    expect((await f.lock()).groups[item]?.targets).toEqual({
      cs: expect.objectContaining({ count: true, origin: 'baseline' }), en: expect.objectContaining({ count: true, origin: 'baseline' }) })
    expect(await runGroupedPipeline(f.pipeline, { check: true })).toMatchObject({ invalid: 0, pending: 1, countPending: 0 })
  })

  it('sends the count message to a run limited to a locale without the plural', async () => {
    const f = await fixture(source, { en: { demo: { item: 'Attachment | Attachments' } } })
    expect(await runGroupedPipeline(f.pipeline, { locales: ['fr'] })).toMatchObject({ translated: 1, failed: 0 })
    expect(f.calls.flatMap(call => call.texts)).toEqual([expect.objectContaining({ countMessage: true, pipePluralForms: 2, pipePluralCategories: ['one', 'other'] })])
    expect((await f.read('fr')).demo.item).toBe('fr Anhänge')
    expect((await f.read('en')).demo.item).toBe('Attachment | Attachments')
  })

  it('leaves present values alone in missing mode', async () => {
    const f = await fixture(source, { en: { demo: { item: 'Attachment | Attachments' } }, cs: { demo: { item: 'Přílohy' } } })
    expect(await runGroupedPipeline(f.pipeline, { mode: 'missing' })).toMatchObject({ translated: 1, failed: 0 })
    expect(f.calls.map(call => call.targetLocale)).toEqual(['fr'])
    expect((await f.read('cs')).demo.item).toBe('Přílohy')
  })

  it.each([
    ['en', 'A | B | C', 'en: expected 1 message form(s), received 3'],
    ['cs', 'A | B', 'cs: expected 1 message form(s), received 2'],
  ])('keeps a stray pipe in %s an error without flipping the key', async (locale, value, message) => {
    const f = await fixture(source, { [locale]: { demo: { item: value } } })
    expect((await f.groups()).every(group => !group.countMessage)).toBe(true)
    const result = await f.services.validate()
    expect(result.isValid).toBe(false)
    const status = await f.services.status()
    expect(formErrors(status.diagnostics)).toEqual([expect.objectContaining({ locale, message: expect.stringContaining(message) })])
    expect(formErrors(status.diagnostics)[0]?.message).toContain('the source has one form')
  })

  it('names the locale of a stray form count when another locale has the full set', async () => {
    const f = await fixture(source, { en: { demo: { item: 'Attachment | Attachments' } }, cs: { demo: { item: 'Příloha | Přílohy' } } })
    expect((await f.groups()).every(group => group.countMessage)).toBe(true)
    const status = await f.services.status()
    expect(formErrors(status.diagnostics)).toEqual([expect.objectContaining({ locale: 'cs', message: 'cs: expected 1 or 3 message form(s), received 2' })])
    expect(status.locales).toEqual([
      expect.objectContaining({ locale: 'cs', invalid: 1 }),
      expect.objectContaining({ locale: 'en', invalid: 0 }),
      expect.objectContaining({ locale: 'fr', missing: 1 }),
    ])
  })

  it('makes the other locales stale when the plural is added later', async () => {
    const f = await fixture(source, { en: { demo: { item: 'Attachments' } }, cs: { demo: { item: 'Přílohy' } }, fr: { demo: { item: 'Pièces jointes' } } })
    await adoptGroupedOutputs(f.context, { locales: ['cs', 'en', 'fr'] })
    expect(await runGroupedPipeline(f.pipeline, { check: true })).toMatchObject({ pending: 0 })
    await f.write('en', { demo: { item: 'Attachment | Attachments' } })
    const status = await f.services.status()
    expect(status.locales).toEqual([
      expect.objectContaining({ locale: 'cs', outdated: 1, invalid: 0 }),
      expect.objectContaining({ locale: 'en', invalid: 0 }),
      expect.objectContaining({ locale: 'fr', outdated: 1, invalid: 0 }),
    ])
  })

  it('flips back when no target holds a full plural set any more', async () => {
    const f = await fixture(source, { en: { demo: { item: 'Attachment | Attachments' } }, cs: { demo: { item: 'Přílohy' } }, fr: { demo: { item: 'Pièces jointes' } } })
    await adoptGroupedOutputs(f.context, { locales: ['cs', 'en', 'fr'] })
    expect(await runGroupedPipeline(f.pipeline, { check: true })).toMatchObject({ pending: 0, invalid: 0 })
    await f.write('en', { demo: { item: 'Attachments' } })
    expect((await f.groups()).map(group => [group.locale, group.countMessage, group.render.targetForms, group.valid]))
      .toEqual([['cs', false, 1, true], ['en', false, 1, true], ['fr', false, 1, true]])
    expect(await f.services.validate()).toMatchObject({ isValid: true })
    const status = await f.services.status()
    expect(status.locales).toEqual([
      expect.objectContaining({ locale: 'cs', outdated: 1, invalid: 0 }),
      expect.objectContaining({ locale: 'en', invalid: 0 }),
      expect.objectContaining({ locale: 'fr', outdated: 1, invalid: 0 }),
    ])
  })

  it.each([
    ['source mode', { output: { pipePlurals: 'source' } }],
    ['i18next', { outputFormat: 'i18next', output: {} }],
  ])('keeps %s unchanged', async (_name, overrides) => {
    const f = await fixture(source, { en: { demo: { item: 'Attachment | Attachments' } } }, overrides)
    expect((await f.groups()).every(group => !group.countMessage)).toBe(true)
    expect((await inspectGrouped(f.context, 'lock-independent-validation')).snapshot.countHints.size).toBe(0)
  })

  it('ignores the hint for raw and source-locale groups', async () => {
    const f = await fixture({ demo: { item: { $raw: true, $value: 'Anhänge' } } }, { en: { demo: { item: 'Attachment | Attachments' } } })
    expect((await f.groups()).every(group => !group.countMessage)).toBe(true)
    const g = await fixture(source, { en: { demo: { item: 'Attachment | Attachments' } } })
    await runGroupedPipeline(g.pipeline, { locales: ['fr'] })
    expect((await g.read('de')).demo.item).toBe('Anhänge')
  })

  it.each([
    ['pipe source', { demo: { item: 'Datei | Dateien' } }],
    ['structured source', { demo: { item: { $one: 'Datei', $other: 'Dateien' } } }],
  ])('passes qa for a collapsed target of a multi-form %s', async (_name, input) => {
    const f = await fixture(input, { cs: { demo: { item: 'Soubory' } } }, { targetLocales: ['cs'] })
    expect(await f.services.validate()).toMatchObject({ isValid: true })
    const qa = await f.qa()
    expect(qa.findings.filter(finding => finding.check === 'pipe-plurals')).toEqual([])
    expect(qa.errors).toBe(0)
  })
})
