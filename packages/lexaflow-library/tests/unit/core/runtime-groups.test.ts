import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildDefaultConfig } from '../../../src/config/defaults.js'
import { buildRuntimeGroups, buildSourceRuntimeGroups, groupInputHash } from '../../../src/core/runtime-groups.js'
import { buildSourceCatalog, parseSourceCatalog, SourceCatalogError } from '../../../src/core/source-catalog.js'
import type { LexaflowConfig } from '../../../src/types/config.js'
import type { RuntimeGroup } from '../../../src/types/runtime-group.js'
import { ObservedRuntimeGroupSchema, RuntimeGroupSchema } from '../../../src/types/runtime-group.js'
import type { SourceCatalog } from '../../../src/types/source-tree.js'
import { testConfig } from '../../support/config.js'

function config(): LexaflowConfig {
  return { ...buildDefaultConfig(), sourceLocale: 'de', targetLocales: ['en'], outputDir: '/project/output' }
}

function catalog(input: unknown, namespace = '', file = '/project/source.de.json'): SourceCatalog {
  return buildSourceCatalog(input, { namespace, file })
}

function groups(input: unknown, options = config()): RuntimeGroup[] {
  return fromCatalogs([catalog(input)], options)
}

function fromCatalogs(catalogs: readonly SourceCatalog[], options: LexaflowConfig): RuntimeGroup[] {
  return buildRuntimeGroups(catalogs.flatMap(item => item.entries), new Map(catalogs.map(item => [item.file, item.tree])), options)
}

function first(values: readonly RuntimeGroup[]): RuntimeGroup {
  const value = values[0]
  if (!value) throw new Error('Expected a runtime group')
  return value
}

function hashes(values: readonly RuntimeGroup[]): string[] {
  return values.map(groupInputHash)
}

describe('runtime group definitions', () => {
  it('groups each Vue gender variant as a complete ordered pipe message', () => {
    const result = groups({ person: { '$female.$other': 'Viele Frauen', '$male.$one': 'Ein Mann', '$female.$one': 'Eine Frau', '$male.$other': 'Viele Männer' } })
    expect(result.map(group => group.runtimeKey)).toEqual([['person', 'female'], ['person', 'male']])
    for (const group of result) {
      expect(group.requiredForms).toEqual(['one', 'other'])
      expect(group.members.map(member => member.entry.pluralForm)).toEqual(['one', 'other'])
      expect(group.sourceMembers).toHaveLength(2)
      expect(group.memberIds).toHaveLength(2)
      expect(group).not.toHaveProperty('present')
      expect(group).not.toHaveProperty('valid')
      expect(group.outputPath).toBe('/project/output/en.json')
    }
  })

  it('discovers all configured locale forms and generated anchors without a provider', () => {
    const options = config()
    options.targetLocales = ['pl', 'ja', 'pl']
    options.output.pipePlurals = 'cldr'
    const result = groups({ pages: { $one: 'Eine Seite', $other: 'Viele Seiten' } }, options)
    expect(result.map(group => group.locale)).toEqual(['ja', 'pl'])
    expect(result.map(group => group.requiredForms)).toEqual([['other'], ['one', 'few', 'many']])
    const polish = result.find(group => group.locale === 'pl')
    if (!polish) throw new Error('Missing Polish group')
    expect(polish.members.map(member => [member.entry.pluralForm, member.recipe, member.entry.generated ?? false]))
      .toEqual([['one', 'source', false], ['few', 'clone-other', true], ['many', 'clone-other', true]])
    expect(polish.members[1]?.anchorId).toBe(polish.sourceMembers[1]?.id)
    expect(polish.members[1]?.entry.value).toBe('Viele Seiten')
    expect(polish.memberIds).toHaveLength(4)
    expect(result[0]?.id).toBe(result[1]?.id)
    expect(groupInputHash(first(result))).not.toBe(groupInputHash(polish))
  })

  it('keeps a leading zero and honors configured target form order', () => {
    const options = config()
    options.targetLocales = ['pl']
    options.output.pipePlurals = 'cldr'
    options.output.pluralForms = { pl: ['many', 'one', 'few'] }
    const group = first(groups({ pages: { $zero: 'Keine', $one: 'Eine', $other: 'Viele' } }, options))
    expect(group.requiredForms).toEqual(['zero', 'many', 'one', 'few'])
    expect(group.render.targetForms).toBe(4)
  })

  it.each([
    { forms: { $zero: 'Keine', $other: 'Viele' }, expected: ['zero', 'one', 'few', 'many'] },
    { forms: { $zero: 'Keine', $one: 'Eine', $other: 'Viele' }, expected: ['zero', 'one', 'few', 'many'] },
    { forms: { $zero: 'Keine', $one: 'Eine', $few: 'Wenige', $other: 'Viele' }, expected: ['zero', 'one', 'few', 'many'] },
    { forms: { $other: 'Viele' }, expected: ['one', 'few', 'many'] },
    { forms: { $one: 'Eine', $other: 'Viele' }, expected: ['one', 'few', 'many'] },
    { forms: { $one: 'Eine', $few: 'Wenige', $other: 'Viele' }, expected: ['one', 'few', 'many'] },
  ])('uses named structured categories instead of branch count %#', ({ forms, expected }) => {
    const options = config()
    options.targetLocales = ['pl']
    options.output.pipePlurals = 'cldr'
    const group = first(groups({ pages: forms }, options))
    expect(group.requiredForms).toEqual(expected)
    expect(group.members.map(member => member.entry.pluralForm)).toEqual(expected)
    expect(group.render.targetForms).toBe(expected.length)
    const zero = group.members.find(member => member.entry.pluralForm === 'zero')
    if (Object.hasOwn(forms, '$zero')) {
      expect(zero?.recipe).toBe('source')
      expect(zero?.entry.value).toBe('Keine')
    } else expect(zero).toBeUndefined()
  })

  it.each([
    { locale: 'ja', zero: true, expected: ['zero', 'other'] },
    { locale: 'ja', zero: false, expected: ['other'] },
    { locale: 'ar', zero: true, expected: ['zero', 'one', 'two', 'few', 'many', 'other'] },
    { locale: 'ar', zero: false, expected: ['zero', 'one', 'two', 'few', 'many', 'other'] },
  ])('retains explicit zero without duplicating native target zero: $locale/$zero', ({ locale, zero, expected }) => {
    const options = config()
    options.targetLocales = [locale]
    options.output.pipePlurals = 'cldr'
    const forms = zero ? { $zero: 'Keine', $other: 'Viele' } : { $other: 'Viele' }
    const group = first(groups({ pages: forms }, options))
    expect(group.requiredForms).toEqual(expected)
    expect(new Set(group.requiredForms).size).toBe(expected.length)
    const zeroMember = group.members.find(member => member.entry.pluralForm === 'zero')
    if (locale === 'ar') expect(zeroMember?.recipe).toBe(zero ? 'source' : 'clone-other')
  })

  it('keeps an explicit zero before overridden target categories regardless of source branch count', () => {
    const options = config()
    options.targetLocales = ['pl']
    options.output.pipePlurals = 'cldr'
    options.output.pluralForms = { pl: ['many', 'one', 'zero', 'few'] }
    expect(first(groups({ pages: { $zero: 'Keine', $other: 'Viele' } }, options)).requiredForms)
      .toEqual(['zero', 'many', 'one', 'few'])
  })

  it('uses count signals and raw pipe syntax without confusing literal pipes', () => {
    const options = config()
    options.targetLocales = ['pl']
    options.output.pipePlurals = 'cldr'
    const result = groups({ count: '{{count}} Seiten', pipe: "{'|'}", compact: 'eine|viele', raw: { $value: '{{count}} roh', $raw: true } }, options)
    const byKey = new Map(result.map(group => [group.runtimeKey[0], group]))
    expect(byKey.get('count')?.render.targetForms).toBe(3)
    expect(byKey.get('count')?.countMessage).toBe(true)
    expect(byKey.get('compact')?.render.targetForms).toBe(3)
    expect(byKey.get('pipe')?.render.targetForms).toBe(1)
    expect(byKey.get('pipe')?.countMessage).toBe(false)
    expect(byKey.get('raw')?.render.targetForms).toBe(1)
  })

  it('does not infer application-only count arguments and honors disabled source signals', () => {
    const options = config()
    options.output.pipePlurals = 'cldr'
    options.output.countVariables = []
    expect(first(groups({ title: '{{count}} Seiten' }, options)).countMessage).toBe(false)
    expect(first(groups({ title: 'Seiten' }, options)).render.targetForms).toBe(1)
  })

  it('keeps literal dotted keys distinct from nested paths until flat output is requested', () => {
    expect(first(groups({ 'nav.home': 'Home' })).runtimeKey).toEqual(['nav.home'])
    expect(first(groups({ nav: { home: 'Home' } })).runtimeKey).toEqual(['nav', 'home'])
    const options = config()
    options.output.flatKeys = true
    expect(first(groups({ nav: { home: 'Home' } }, options)).runtimeKey).toEqual(['nav.home'])
  })

  it('retains recursive array indices and numeric object keys, including flat object chains', () => {
    const options = config()
    options.output.flatKeys = true
    const result = groups({ section: { steps: [{ title: { label: 'Fold' } }, ['Smooth']] }, numeric: { '0': 'Object' } }, options)
    expect(result.map(group => group.runtimeKey)).toEqual([
      ['numeric.0'], ['section.steps', 0, 'title.label'], ['section.steps', 1, 0],
    ])
    expect(first(groups({ list: ['A'] })).runtimeKey).toEqual(['list', 0])
    expect(first(groups({ list: { '0': 'A' } })).runtimeKey).toEqual(['list', '0'])
  })

  it('supports Vue plural and gender families directly inside an array', () => {
    const result = groups({ list: [{ '$male.$one': 'Einer', '$male.$other': 'Viele' }] })
    expect(first(result).runtimeKey).toEqual(['list', 0, 'male'])
    expect(first(result).sourceMembers[0]?.logicalPath).toEqual(['list', 0])
  })

  it('emits i18next families as distinct generated suffix leaves', () => {
    const options = config()
    options.outputFormat = 'i18next'
    options.targetLocales = ['pl']
    const result = groups({ person: { '$male.$one': 'Einer', '$male.$other': 'Viele' } }, options)
    expect(result.map(group => group.runtimeKey)).toEqual([
      ['person_male_few'], ['person_male_many'], ['person_male_one'], ['person_male_other'],
    ])
    expect(result.every(group => group.members.length === 1 && group.render.targetForms === 1)).toBe(true)
    expect(first(result).members[0]?.recipe).toBe('clone-other')
    expect(first(result).sourceMembers[0]?.entry.pluralForm).toBe('other')
  })

  it('honors explicit i18next generation opt-out and Vue generation opt-in', () => {
    const options = config()
    options.outputFormat = 'i18next'
    options.targetLocales = ['pl']
    options.translation.fillPluralForms = false
    expect(groups({ pages: { $one: 'Eine', $other: 'Viele' } }, options)).toHaveLength(2)
    options.outputFormat = 'vue-i18n'
    options.translation.fillPluralForms = true
    expect(() => groups({ pages: { $one: 'Eine', $other: 'Viele' } }, options)).toThrow('requires CLDR mode')
    options.output.pipePlurals = 'cldr'
    options.output.pluralDecimals = 'cldr'
    expect(first(groups({ pages: { $one: 'Eine', $other: 'Viele' } }, options)).requiredForms)
      .toEqual(['one', 'few', 'many', 'other'])
  })

  it('rejects i18next direct index suffixes and supports named plural children in array items', () => {
    const options = config()
    options.outputFormat = 'i18next'
    options.translation.fillPluralForms = false
    try {
      groups({ list: [{ $one: 'Eine', $other: 'Viele' }] }, options)
      throw new Error('Expected unsupported array suffix rejection')
    } catch (error) {
      expect(error).toBeInstanceOf(SourceCatalogError)
      if (!(error instanceof SourceCatalogError)) throw error
      expect(error.code).toBe('SOURCE_INVALID')
      expect(error.sourcePath).toEqual(['list', 0, '$one'])
      expect(error.message).toContain('i18next cannot suffix a direct array index')
    }
    expect(groups({ list: [{ pages: { $one: 'Eine', $other: 'Viele' } }] }, options).map(group => group.runtimeKey))
      .toEqual([['list', 0, 'pages_one'], ['list', 0, 'pages_other']])
  })

  it('builds a separate source-locale definition without changing targets', () => {
    const options = config()
    options.targetLocales = ['pl']
    options.output.pipePlurals = 'cldr'
    const source = catalog({ pages: { $one: 'Eine', $other: 'Viele' } })
    const trees = new Map([[source.file, source.tree]])
    const group = first(buildSourceRuntimeGroups(source.entries, trees, options))
    expect(group.locale).toBe('de')
    expect(group.requiredForms).toEqual(['one', 'other'])
    expect(group.members.every(member => member.recipe === 'source')).toBe(true)
    expect(options.targetLocales).toEqual(['pl'])
    expect(first(buildRuntimeGroups(source.entries, trees, options)).locale).toBe('pl')
  })

  it('leaves empty input/target scopes empty and validates observation separately', () => {
    expect(buildRuntimeGroups([], new Map(), config())).toEqual([])
    const options = config()
    options.targetLocales = []
    expect(groups({ title: 'Title' }, options)).toEqual([])
    const group = first(groups({ title: 'Title' }))
    expect(ObservedRuntimeGroupSchema.safeParse(group).success).toBe(false)
    expect(ObservedRuntimeGroupSchema.safeParse({ ...group, present: true, observedValue: '', valid: false }).success).toBe(true)
  })
})

describe('runtime address validation', () => {
  it('rejects duplicate portable source identities across files', () => {
    const sources = [catalog({ title: 'A' }, '', '/project/a.de.json'), catalog({ title: 'B' }, '', '/project/b.de.json')]
    expect(() => fromCatalogs(sources, config())).toThrow('Source member')
  })

  it('refuses namespace/file-path collisions without adding namespace prefixes', () => {
    const sources = [catalog({ title: 'A' }, 'a', '/project/a.de.json'), catalog({ title: 'B' }, 'b', '/project/b.de.json')]
    expect(() => fromCatalogs(sources, config())).toThrow('Multiple groups target')
    const options = config()
    options.output.namespaceMode = 'separate'
    expect(fromCatalogs(sources, options).map(group => group.outputPath)).toEqual(['/project/output/en/a.json', '/project/output/en/b.json'])
  })

  it.each([
    [{ value: { $value: 'Simple', $male: 'Male' } }, 'Multiple groups target'],
    [{ value: { $value: 'Simple', $one: 'One' } }, 'combine $value'],
  ])('rejects incompatible leaf/container membership %#', (input, message) => {
    expect(() => groups(input)).toThrow(message)
  })

  it('rejects typed container collisions and flat-key collisions between merged namespaces', () => {
    const options = config()
    const sources = [catalog({ items: ['A'] }, 'a', '/project/a.de.json'), catalog({ items: { other: 'B' } }, 'b', '/project/b.de.json')]
    expect(() => fromCatalogs(sources, options)).toThrow('both object and array containers')
    options.output.flatKeys = true
    const flat = [catalog({ 'nav.home': 'A' }, 'a', '/project/a.de.json'), catalog({ nav: { home: 'B' } }, 'b', '/project/b.de.json')]
    expect(() => fromCatalogs(flat, options)).toThrow('Multiple groups target')
  })

  it('refuses locales resolving to the same output leaf', () => {
    const options = config()
    options.targetLocales = ['en', 'pl']
    options.output.path = '{outputDir}/same.json'
    expect(() => groups({ title: 'Title' }, options)).toThrow('Multiple groups target')
  })

  it('requires retained matching typed source trees before forming groups', () => {
    const source = catalog({ title: 'Title' })
    expect(() => buildRuntimeGroups(source.entries, new Map(), config())).toThrow('source tree is missing')
    const entry = source.entries[0]
    if (!entry) throw new Error('Missing source entry')
    expect(() => buildRuntimeGroups([{ ...entry, value: 'Changed' }], new Map([[source.file, source.tree]]), config())).toThrow('differs from the retained source tree')
    expect(() => buildRuntimeGroups([{ ...entry, sourcePath: [0] }], new Map([[source.file, source.tree]]), config())).toThrow()
  })

  it('refuses target generation without a source other anchor', () => {
    const options = config()
    options.targetLocales = ['pl']
    options.output.pipePlurals = 'cldr'
    expect(() => groups({ pages: { $one: 'Eine', $few: 'Wenige' } }, options)).toThrow('source $other anchor')
  })
})

describe('source form mapping boundaries', () => {
  it('rejects source indices outside the original pipe or with the wrong target width', () => {
    const group = first(groups({ value: 'one|other' }))
    expect(RuntimeGroupSchema.safeParse({ ...group, render: { ...group.render, sourceFormIndices: [0] } }).success).toBe(false)
    expect(RuntimeGroupSchema.safeParse({ ...group, render: { ...group.render, sourceFormIndices: [0, 2] } }).success).toBe(false)
    expect(RuntimeGroupSchema.safeParse(group).success).toBe(true)
  })
})

describe('whole-group source fingerprints', () => {
  it('stales the whole pipe group when any source branch changes', () => {
    const before = first(groups({ pages: { $one: 'Eine', $other: 'Viele' } }))
    const after = first(groups({ pages: { $one: 'Eine neue', $other: 'Viele' } }))
    expect(before.id).toBe(after.id)
    expect(groupInputHash(before)).not.toBe(groupInputHash(after))
    expect(groupInputHash(before)).toMatch(/^[a-f0-9]{64}$/)
  })

  it.each([
    ['$context', 'Page'], ['$example', 'A preview'], ['$note', 'Short'], ['$maxLength', 12], ['$raw', true],
  ])('includes source guidance or raw input %s', (field, value) => {
    expect(hashes(groups({ title: { $value: 'Title' } }))).not.toEqual(hashes(groups({ title: { $value: 'Title', [field]: value } })))
  })

  it('keeps identity/hash portable across checkout, source-file and output-directory relocation', () => {
    const a = catalog({ title: 'Title' }, 'a', '/first/project/a.de.json')
    const b = catalog({ title: 'Title' }, 'a', '/second/project/a.de.json')
    const left = config()
    const right = config()
    left.outputDir = '/first/output'
    right.outputDir = '/second/output'
    right.lockFile = '/second/lock.json'
    right.sourceFiles = ['/second/project/*.json']
    right.output.path = '{outputDir}/custom/{locale}.json'
    const before = first(fromCatalogs([a], left))
    const after = first(fromCatalogs([b], right))
    expect(before.outputPath).not.toBe(after.outputPath)
    expect(before.id).toBe(after.id)
    expect(groupInputHash(before)).toBe(groupInputHash(after))
  })

  it('ignores provider/model, planner policies, glossary, style and validation-only settings', () => {
    const left = config()
    const right = config()
    right.adapter = 'ai'
    right.ai = testConfig({ ai: { provider: 'anthropic', model: 'different', glossary: { en: { title: 'heading' } }, customInstructions: ['New style'], formality: 'more' } }).ai
    right.handWrittenLocales = ['en']
    right.validation.orphanedKeys = 'error'
    Object.assign(right.validation, { htmlMessages: 'reject', linkFallbackLocales: ['de', 'en'] })
    expect(hashes(groups({ title: 'Title' }, left))).toEqual(hashes(groups({ title: 'Title' }, right)))
  })

  it('does not change hashes for traversal order or unrelated configured locale subsets', () => {
    const left = config()
    const right = config()
    right.targetLocales = ['pl', 'en']
    const before = groups({ pages: { $other: 'Viele', $one: 'Eine' }, title: 'Title' }, left)
    const after = groups({ title: 'Title', pages: { $one: 'Eine', $other: 'Viele' } }, right).filter(group => group.locale === 'en')
    expect(before.map(group => group.id)).toEqual(after.map(group => group.id))
    expect(hashes(before)).toEqual(hashes(after))
  })

  it('includes typed logical paths, container kinds and target render policy', () => {
    expect(hashes(groups({ items: ['A'] }))).not.toEqual(hashes(groups({ items: { '0': 'A' } })))
    const before = first(groups({ pages: { $one: 'Eine', $other: 'Viele' } }))
    const options = config()
    options.output.pipePlurals = 'cldr'
    options.output.pluralDecimals = 'cldr'
    const after = first(groups({ pages: { $one: 'Eine', $other: 'Viele' } }, options))
    expect(before.id).toBe(after.id)
    expect(groupInputHash(before)).not.toBe(groupInputHash(after))
  })

  it('updates generated forms when the source other anchor changes', () => {
    const options = config()
    options.outputFormat = 'i18next'
    options.targetLocales = ['pl']
    const before = groups({ pages: { $one: 'Eine', $other: 'Viele' } }, options)
    const after = groups({ pages: { $one: 'Eine', $other: 'Neue viele' } }, options)
    const changed = before.filter(group => groupInputHash(group) !== groupInputHash(first(after.filter(candidate => candidate.id === group.id)))).map(group => group.runtimeKey)
    expect(changed).toEqual([['pages_few'], ['pages_many'], ['pages_other']])
  })

  it('does not mutate caller-owned trees, entries or config', () => {
    const source = catalog({ pages: { $other: 'Viele', $one: 'Eine' } })
    const options = config()
    const before = structuredClone({ source, options })
    fromCatalogs([source], options)
    expect({ source, options }).toEqual(before)
  })

  it('groups the shared root and two namespace fixture catalogs', () => {
    const fixtures = resolve(import.meta.dirname, '../../../../../tests/compat/fixtures/catalog')
    const sources = [['lexaflow.de.json', ''], ['workshop.de.json5', 'workshop'], ['account.de.yaml', 'account']]
      .map(([name, namespace]) => {
        if (name === undefined || namespace === undefined) throw new Error('Invalid fixture definition')
        return parseSourceCatalog(resolve(fixtures, name), readFileSync(resolve(fixtures, name), 'utf8'), { namespace })
      })
    const options = config()
    expect(() => fromCatalogs(sources, options)).toThrow('use CLDR mode')
    options.output.pipePlurals = 'cldr'
    const result = fromCatalogs(sources, options)
    expect(new Set(result.map(group => group.sourceMembers[0]?.entry.namespace))).toEqual(new Set(['', 'workshop', 'account']))
    expect(result.some(group => group.runtimeKey.some(segment => typeof segment === 'number'))).toBe(true)
    expect(result.filter(group => group.sourceMembers.some(member => member.entry.baseKey === 'workshop.members.message')).map(group => group.runtimeKey))
      .toEqual([['workshop.members.message', 'female'], ['workshop.members.message', 'male'], ['workshop.members.message', 'neutral']])
  })
})
