import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createI18n } from 'vue-i18n'
import { z } from 'zod'
import { buildDefaultConfig } from '../../src/config/defaults.js'
import { buildRuntimeGroups, buildSourceRuntimeGroups } from '../../src/core/runtime-groups.js'
import { buildSourceCatalog, parseSourceCatalog } from '../../src/core/source-catalog.js'
import {
  emitGroupedDocument, emitSourceGroupedDocument, mergeGroupedValues, parseGroupedDocument,
  readGroupedValue, renderGroupedMessage, renderSourceGroupedMessage,
} from '../../src/emitters/grouped.js'
import { pluralRulesFor } from '../../src/plural-rules.js'
import type { LexaflowConfig } from '../../src/types/config.js'
import type { RuntimeGroup } from '../../src/types/runtime-group.js'
import type { SourceCatalog } from '../../src/types/source-tree.js'

function config(format: LexaflowConfig['outputFormat'] = 'vue-i18n'): LexaflowConfig {
  return { ...buildDefaultConfig(), sourceLocale: 'de', targetLocales: ['en'], outputFormat: format, outputDir: '/project/output' }
}

function catalog(input: unknown, namespace = ''): SourceCatalog {
  return buildSourceCatalog(input, { file: `/project/${namespace || 'root'}.de.json`, namespace })
}

function groups(catalogs: readonly SourceCatalog[], options: LexaflowConfig, source = false): RuntimeGroup[] {
  const entries = catalogs.flatMap(value => value.entries)
  const trees = new Map(catalogs.map(value => [value.file, value.tree]))
  return source ? buildSourceRuntimeGroups(entries, trees, options) : buildRuntimeGroups(entries, trees, options)
}

function first(values: readonly RuntimeGroup[]): RuntimeGroup {
  const value = values[0]
  if (!value) throw new Error('Missing test group')
  return value
}

describe('provider-free grouped source emission', () => {
  it.each(['vue-i18n', 'nuxt-i18n'])('restores source interpolation, raw values, links and literals for %s', (format) => {
    const options = config(format === 'nuxt-i18n' ? 'nuxt-i18n' : 'vue-i18n')
    const input = {
      product: 'Paper', greeting: 'Hello {{name}}', spaced: 'Hello {{ name }}', listed: 'Hello {{0}}',
      raw: { $value: 'Raw {{name}} @:product', $raw: true },
      rawLiteral: { $value: "Use {'{'}braces{'}'} {'@'} {'|'}", $raw: true },
      rawList: { $value: '{{0}} and {{0}}', $raw: true },
      rawPlural: { $raw: true, $one: 'One {{count}} paper', $other: '{{count}} papers' },
      linked: 'Open @:product', upper: 'Open @.upper:product',
      quoted: "Open @:{'product'}", email: 'Write to info@example.com', braces: 'Use {braces} and } here',
      price: 'Costs $5, not ${amount}', literal: "Yes {'|'} No", placeholderText: 'Keep __LEXAFLOW_1__ and {{name}}',
      protectedMarker: "{'__LEXAFLOW_2__'} {{name}}", variableMarker: '{{__LEXAFLOW_2__}} {{name}}',
    }
    const source = catalog(input)
    const content = emitSourceGroupedDocument(groups([source], options, true), [source.tree])
    const messages = z.record(z.string(), z.string()).parse(parseGroupedDocument(content))
    const i18n = createI18n({ legacy: false, locale: 'de', messages: { de: messages }, missingWarn: false, fallbackWarn: false })
    try {
      expect(messages.greeting).toBe('Hello {name}')
      expect(messages.raw).toBe('Raw {name} @:product')
      expect(i18n.global.t('greeting', { name: 'Ada' })).toBe('Hello Ada')
      expect(i18n.global.t('spaced', { name: 'Ada' })).toBe('Hello Ada')
      expect(i18n.global.t('listed', ['Ada'])).toBe('Hello Ada')
      expect(i18n.global.t('raw', { name: 'Ada' })).toBe('Raw Ada Paper')
      expect(i18n.global.t('rawLiteral')).toBe('Use {braces} @ |')
      expect(i18n.global.t('rawList', ['Ada'])).toBe('Ada and Ada')
      expect(i18n.global.t('rawPlural', 1)).toBe('One 1 paper')
      expect(i18n.global.t('rawPlural', 5)).toBe('5 papers')
      expect(i18n.global.t('linked')).toBe('Open Paper')
      expect(i18n.global.t('upper')).toBe('Open PAPER')
      expect(i18n.global.t('quoted')).toBe('Open Paper')
      expect(i18n.global.t('email')).toBe(input.email)
      expect(i18n.global.t('braces')).toBe(input.braces)
      expect(i18n.global.t('price')).toBe(input.price)
      expect(i18n.global.t('literal')).toBe('Yes | No')
      expect(i18n.global.t('placeholderText', { name: 'Ada' })).toBe('Keep __LEXAFLOW_1__ and Ada')
      expect(i18n.global.t('protectedMarker', { name: 'Ada' })).toBe('__LEXAFLOW_2__ Ada')
      expect(i18n.global.t('variableMarker', { __LEXAFLOW_2__: 'First', name: 'Ada' })).toBe('First Ada')
    } finally { i18n.dispose() }
  })

  it('preserves already-valid Vue source syntax, including repeated/list placeholders and compact plural pipes', () => {
    const options = config()
    options.interpolation = { prefix: '{', suffix: '}' }
    const values = {
      product: 'Paper', repeated: '{name} and {name}', listed: '{0} and {1}',
      literal: "{'{'}x{'}'} {'@'} {'|'}", count: "none|one {'|'} item|{count} items", linked: '@.lower:product',
    }
    const source = catalog(values)
    const messages = z.record(z.string(), z.string()).parse(parseGroupedDocument(emitSourceGroupedDocument(groups([source], options, true), [source.tree])))
    expect(messages).toEqual(values)
    const i18n = createI18n({ legacy: false, locale: 'de', messages: { de: messages } })
    try {
      expect(i18n.global.t('repeated', { name: 'Ada' })).toBe('Ada and Ada')
      expect(i18n.global.t('listed', ['A', 'B'])).toBe('A and B')
      expect(i18n.global.t('literal')).toBe('{x} @ |')
      expect(i18n.global.t('count', 1)).toBe('one | item')
      expect(i18n.global.t('count', 5)).toBe('5 items')
      expect(i18n.global.t('linked')).toBe('paper')
    } finally { i18n.dispose() }
  })

  it('maps source/raw opaque branches through the profile without splitting a protected literal pipe', () => {
    const options = config()
    options.targetLocales = ['pl']
    options.output.pipePlurals = 'cldr'
    const source = catalog({ count: { $raw: true, $value: "No {'|'} papers | One {{count}} paper | Many {{count}} papers" } })
    const target = first(groups([source], options))
    expect(target.requiredForms).toEqual(['zero', 'one', 'few', 'many'])
    const copied = renderSourceGroupedMessage(target)
    expect(copied).toBe("No {'|'} papers | One {count} paper | Many {count} papers | Many {count} papers")
    const messages = z.object({ count: z.string() }).parse(parseGroupedDocument(emitGroupedDocument([target], new Map([[target.id, copied]]))))
    const i18n = createI18n({ legacy: false, locale: 'pl', messages: { pl: messages }, pluralRules: pluralRulesFor(['pl'], undefined, { decimals: 'last' }) })
    try {
      expect([0, 1, 2, 5, 22, 0.5].map(count => i18n.global.t('count', count))).toEqual([
        'No | papers', 'One 1 paper', 'Many 2 papers', 'Many 5 papers', 'Many 22 papers', 'Many 0.5 papers',
      ])
    } finally { i18n.dispose() }
  })

  it('uses tokenized source-copy indices even when custom interpolation delimiters contain pipes', () => {
    const options = config()
    options.targetLocales = ['pl']
    options.interpolation = { prefix: '<|', suffix: '|>' }
    options.output.pipePlurals = 'cldr'
    const source = catalog({ count: 'One <|count|> paper | Many <|count|> papers' })
    const target = first(groups([source], options))
    expect(renderSourceGroupedMessage(target)).toBe('One {count} paper | Many {count} papers | Many {count} papers')
  })

  it('normalizes sparse zero/other structured source to one runtime-compatible source-count layout', () => {
    const options = config()
    const source = catalog({ sparse: { $zero: 'None', $other: '{{count}} papers' }, regular: { $one: 'One', $other: '{{count}} papers' } })
    const messages = z.record(z.string(), z.string()).parse(parseGroupedDocument(emitSourceGroupedDocument(groups([source], options, true), [source.tree])))
    expect(messages.sparse).toBe('None | {count} papers | {count} papers')
    const i18n = createI18n({ legacy: false, locale: 'de', messages: { de: messages }, pluralRules: pluralRulesFor(['de'], undefined, { mode: 'source' }) })
    try {
      expect([0, 1, 2, 0.5].map(count => i18n.global.t('sparse', count))).toEqual(['None', '1 papers', '2 papers', '0.5 papers'])
      expect([0, 1, 2, 0.5].map(count => i18n.global.t('regular', count))).toEqual(['0 papers', 'One', '2 papers', '0.5 papers'])
    } finally { i18n.dispose() }
  })

  it('renders dense catalog/string/nested arrays with tm and rt without flattening numeric keys', () => {
    const options = config()
    const source = catalog({ cards: [{ title: 'Hello {{name}}', lines: ['First', 'Second'] }, { title: 'Again', lines: ['Third'] }], numeric: { '0': 'Object zero' } })
    const messages = z.object({ cards: z.array(z.object({ title: z.string(), lines: z.array(z.string()) })), numeric: z.object({ '0': z.string() }) })
      .parse(parseGroupedDocument(emitSourceGroupedDocument(groups([source], options, true), [source.tree])))
    const i18n = createI18n({ legacy: false, locale: 'de', messages: { de: messages } })
    try {
      const cards = i18n.global.tm('cards')
      expect(Array.isArray(cards)).toBe(true)
      expect(i18n.global.rt(cards[0]?.title ?? '', { name: 'Ada' })).toBe('Hello Ada')
      expect(i18n.global.rt(cards[0]?.lines[1] ?? '')).toBe('Second')
      expect(i18n.global.rt(cards[1]?.title ?? '')).toBe('Again')
      expect(i18n.global.t('numeric.0')).toBe('Object zero')
    } finally { i18n.dispose() }
  })

  it('renders direct array-index gender/plural families without losing variants', () => {
    const options = config()
    const source = catalog({ people: [{ '$male.$one': 'One man', '$male.$other': '{{count}} men', '$female.$one': 'One woman', '$female.$other': '{{count}} women' }] })
    const messages = z.object({ people: z.array(z.object({ male: z.string(), female: z.string() })) })
      .parse(parseGroupedDocument(emitSourceGroupedDocument(groups([source], options, true), [source.tree])))
    const i18n = createI18n({ legacy: false, locale: 'de', messages: { de: messages } })
    try {
      const people = i18n.global.tm('people')
      expect(i18n.global.rt(people[0]?.male ?? '', { count: 2 }, { plural: 2 })).toBe('2 men')
      expect(i18n.global.rt(people[0]?.female ?? '', { count: 1 }, { plural: 1 })).toBe('One woman')
    } finally { i18n.dispose() }
  })

  it('preserves literal flat keys and requires flatJson to interpret flattened object keys', () => {
    const options = config()
    options.output.flatKeys = true
    const source = catalog({ panel: { title: 'Hello {{name}}' }, cards: [{ detail: { title: 'Card' } }] })
    const messages = z.object({ 'panel.title': z.string(), cards: z.array(z.object({ 'detail.title': z.string() })) })
      .parse(parseGroupedDocument(emitSourceGroupedDocument(groups([source], options, true), [source.tree])))
    expect(messages['panel.title']).toBe('Hello {name}')
    const i18n = createI18n({ legacy: false, locale: 'de', flatJson: true, messages: { de: messages } })
    try {
      expect(i18n.global.t('panel.title', { name: 'Ada' })).toBe('Hello Ada')
      expect(Array.isArray(i18n.global.tm('cards'))).toBe(true)
      expect(i18n.global.rt(i18n.global.tm('cards.0.detail.title'))).toBe('Card')
    } finally { i18n.dispose() }
    const literal = catalog({ 'literal.key': 'Literal' })
    options.output.flatKeys = false
    expect(parseGroupedDocument(emitSourceGroupedDocument(groups([literal], options, true), [literal.tree]))).toEqual({ 'literal.key': 'Literal' })
  })
})

describe('grouped target formats and namespace composition', () => {
  it('matches the active versioned shared catalog oracle and renders its actual composed resources', () => {
    const base = resolve(import.meta.dirname, '../../../../tests/compat/fixtures')
    const manifest = z.object({
      schemaVersion: z.literal(1), corpusId: z.string(),
      cases: z.array(z.object({
        fixtureId: z.string(),
        inputs: z.array(z.object({ path: z.string(), namespace: z.string().optional() })),
        expectedFiles: z.array(z.string()),
        outputOverrides: z.object({ pipePlurals: z.enum(['source', 'cldr']) }).optional(),
      })),
    }).parse(JSON.parse(readFileSync(resolve(base, 'manifest.json'), 'utf8')))
    const fixture = manifest.cases.find(value => value.fixtureId === 'C01-catalog')
    const expectedPath = fixture?.expectedFiles[0]
    if (!fixture || !expectedPath) throw new Error('Missing C01 fixture')
    const options = config()
    options.output.pipePlurals = fixture.outputOverrides?.pipePlurals
    const catalogs = fixture.inputs.map(input => parseSourceCatalog(resolve(base, input.path), readFileSync(resolve(base, input.path), 'utf8'), { namespace: input.namespace ?? '' }))
    const document = parseGroupedDocument(emitSourceGroupedDocument(groups(catalogs, options, true), catalogs.map(value => value.tree)))
    expect(document).toEqual(parseGroupedDocument(readFileSync(resolve(base, expectedPath), 'utf8')))
    expect(manifest.corpusId).toBe('moonbeam-workshop-v2')
    const messages = z.object({
      'brand.name': z.string(), 'welcome.message': z.string(), 'links.workshop.message': z.string(), 'symbols.message': z.string(),
      'workshop.sheets.message': z.string(), 'workshop.title': z.string(), 'workshop.reference.message': z.string(),
      'workshop.members.message': z.object({ male: z.string(), female: z.string(), neutral: z.string() }),
      profile: z.object({ steps: z.array(z.union([z.string(), z.object({ title: z.string(), tips: z.array(z.string()) })])) }),
    }).parse(document)
    const i18n = createI18n({ legacy: false, locale: 'de', flatJson: true, messages: { de: messages }, pluralRules: pluralRulesFor(['de'], undefined, { decimals: 'last' }) })
    try {
      expect(i18n.global.t('brand.name')).toBe('Moonbeam')
      expect(i18n.global.t('welcome.message', { name: 'Ada' })).toBe('Hallo Ada, willkommen bei Ada.')
      expect(i18n.global.t('links.workshop.message')).toBe('Öffne Papierwerkstatt')
      expect(i18n.global.t('symbols.message')).toBe('Kontakt team@moonbeam.test | {code}')
      expect(i18n.global.t('workshop.sheets.message', 0)).toBe('Keine Blätter')
      expect(i18n.global.t('workshop.sheets.message', 1)).toBe('1 Blatt')
      expect(i18n.global.t('workshop.sheets.message', 5)).toBe('5 Blätter')
      expect(i18n.global.t('workshop.members.message.female', 2)).toBe('2 Gestalterinnen im Team')
      expect(i18n.global.t('workshop.reference.message')).toBe('Siehe PAPIERWERKSTATT und Papierwerkstatt')
      expect(Array.isArray(i18n.global.tm('profile.steps'))).toBe(true)
      expect(i18n.global.rt(i18n.global.tm('profile.steps.1.tips.1'))).toBe('Noch einmal prüfen')
    } finally { i18n.dispose() }
  })

  it('roundtrips i18next gender/plural keys under named array-item fields without source-intent guessing', () => {
    const options = config('i18next')
    options.translation.fillPluralForms = false
    const source = catalog({ people: [{ count: { '$male.$one': 'One man', '$male.$other': '{{count}} men', '$female.$one': 'One woman', '$female.$other': '{{count}} women' } }], title_one: 'Literal suffix', link: '$t(title_one)' })
    const target = groups([source], options)
    const candidates = new Map(target.map(group => [group.id, renderGroupedMessage(group, new Map(group.members.map(member => [member.id, member.entry.value])))]))
    const document = parseGroupedDocument(emitGroupedDocument(target, candidates))
    expect(document).toEqual({ people: [{ count_male_one: 'One man', count_male_other: '{{count}} men', count_female_one: 'One woman', count_female_other: '{{count}} women' }], title_one: 'Literal suffix', link: '$t(title_one)' })
    expect(readGroupedValue(document, ['title_one'])).toEqual({ present: true, value: 'Literal suffix' })
    expect(mergeGroupedValues(target, candidates, { existing: document })).toEqual(document)
    const invalid = catalog({ people: [{ $one: 'One', $other: 'Many' }] })
    expect(() => groups([invalid], options)).toThrow('i18next cannot suffix a direct array index')
  })

  it('merges root and two namespaces without inventing Vue namespace prefixes', () => {
    const options = config()
    const catalogs = [catalog({ product: 'Paper' }), catalog({ account: { title: 'Profile', link: 'Open @:product' } }, 'account'), catalog({ workshop: { action: 'See @:account.title' } }, 'workshop')]
    const source = groups(catalogs, options, true)
    const messages = z.object({ product: z.string(), account: z.object({ title: z.string(), link: z.string() }), workshop: z.object({ action: z.string() }) })
      .parse(parseGroupedDocument(emitSourceGroupedDocument(source, catalogs.map(value => value.tree))))
    const i18n = createI18n({ legacy: false, locale: 'de', messages: { de: messages } })
    try {
      expect(i18n.global.t('account.link')).toBe('Open Paper')
      expect(i18n.global.t('workshop.action')).toBe('See Profile')
    } finally { i18n.dispose() }
  })

  it('renders actual cross-file linked resources when separately emitted files are composed', () => {
    const options = config()
    options.output.path = '{outputDir}/{namespace}/{locale}.json'
    const root = catalog({ product: 'Paper' })
    const child = catalog({ greeting: 'Hello {{name}} @:product' }, 'account')
    const rootMessages = z.record(z.string(), z.string()).parse(parseGroupedDocument(emitSourceGroupedDocument(groups([root], options, true), [root.tree])))
    const childMessages = z.record(z.string(), z.string()).parse(parseGroupedDocument(emitSourceGroupedDocument(groups([child], options, true), [child.tree])))
    const i18n = createI18n({ legacy: false, locale: 'de', messages: { de: { ...rootMessages, ...childMessages } } })
    try { expect(i18n.global.t('greeting', { name: 'Ada' })).toBe('Hello Ada Paper') }
    finally { i18n.dispose() }
    expect(() => emitSourceGroupedDocument(groups([root, child], options, true), [root.tree, child.tree])).toThrow('one output file')
  })
})
