import { describe, expect, it } from 'vitest'
import { buildDefaultConfig } from '../../../src/config/defaults.js'
import { countMessageHints } from '../../../src/core/count-hints.js'
import { buildRuntimeGroups, buildSourceRuntimeGroups, groupInputHash } from '../../../src/core/runtime-groups.js'
import { buildSourceCatalog } from '../../../src/core/source-catalog.js'
import type { RuntimeValue } from '../../../src/emitters/grouped.js'
import type { LexaflowConfig } from '../../../src/types/config.js'

const id = '["",["demo","item"]]'

function setup(source: unknown = { demo: { item: 'Anhänge' } }, changes: (config: LexaflowConfig) => void = () => {}) {
  const config: LexaflowConfig = { ...buildDefaultConfig(), sourceLocale: 'de', targetLocales: ['cs', 'en', 'ja'], outputDir: '/project/out' }
  config.output.pipePlurals = 'cldr'
  changes(config)
  const catalog = buildSourceCatalog(source, { namespace: '', file: '/project/source.json' })
  const trees = new Map([[catalog.file, catalog.tree]])
  const build = (hints?: ReadonlySet<string>) => buildRuntimeGroups(catalog.entries, trees, config, hints)
  const hints = (documents: Record<string, RuntimeValue>) =>
    countMessageHints(build(), group => documents[group.locale], config)
  return { config, build, hints, sourceGroups: () => buildSourceRuntimeGroups(catalog.entries, trees, config) }
}

describe('count message hints', () => {
  it('takes a target with exactly the plural forms of its locale', () => {
    const { hints } = setup()
    expect(hints({ en: { demo: { item: 'Attachment | Attachments' } } })).toEqual(new Set([id]))
    expect(hints({ cs: { demo: { item: 'Příloha | Přílohy | Příloh' } } })).toEqual(new Set([id]))
  })

  it.each([
    ['another form count', { cs: { demo: { item: 'A | B' } } }],
    ['a one-form locale', { ja: { demo: { item: 'A | B' } } }],
    ['one form', { en: { demo: { item: 'Attachments' } } }],
    ['a pipe inside a literal', { en: { demo: { item: "A {'|'} B" } } }],
    ['a non-string value', { en: { demo: { item: 2 } } }],
    ['a blocked path', { en: { demo: 'A | B' } }],
    ['an absent value', { en: {} }],
    ['a value with invalid syntax', { en: { demo: { item: "Attachment {'x | Attachments" } } }],
    ['a value with a dangling brace', { en: { demo: { item: 'Attachment | Attachments {' } } }],
  ])('ignores %s', (_name, documents: Record<string, RuntimeValue>) => {
    expect(setup().hints(documents).size).toBe(0)
  })

  it('applies pluralForms overrides', () => {
    const { hints } = setup(undefined, config => { config.output.pluralForms = { en: ['one', 'many', 'other'] } })
    expect(hints({ en: { demo: { item: 'A | B' } } }).size).toBe(0)
    expect(hints({ en: { demo: { item: 'A | B | C' } } })).toEqual(new Set([id]))
  })

  it.each([
    ['source mode', () => setup(undefined, config => { config.output.pipePlurals = 'source' })],
    ['i18next', () => setup(undefined, config => { config.outputFormat = 'i18next' })],
    ['raw source', () => setup({ demo: { item: { $raw: true, $value: 'Anhänge' } } })],
    ['source with count variable', () => setup({ demo: { item: '{{count}} Anhänge' } })],
    ['multi-form source', () => setup({ demo: { item: 'Anhang | Anhänge' } })],
  ])('gives no hint for %s', (_name, make) => {
    expect(make().hints({ en: { demo: { item: 'Attachment | Attachments' } } }).size).toBe(0)
  })

  it('turns hinted target groups into count messages, but not source groups', () => {
    const { build, sourceGroups } = setup()
    const plain = build()
    const hinted = build(new Set([id]))
    expect(plain.map(group => [group.locale, group.countMessage, group.render.targetForms]))
      .toEqual([['cs', false, 1], ['en', false, 1], ['ja', false, 1]])
    expect(hinted.map(group => [group.locale, group.countMessage, group.render.targetForms, group.requiredForms]))
      .toEqual([['cs', true, 3, ['one', 'few', 'other']], ['en', true, 2, ['one', 'other']], ['ja', true, 1, []]])
    expect(hinted.map(groupInputHash).every((hash, index) => hash !== groupInputHash(plain[index]!))).toBe(true)
    expect(sourceGroups().every(group => !group.countMessage)).toBe(true)
  })
})
