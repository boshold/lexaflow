import { describe, expect, it } from 'vitest'
import { buildDefaultConfig } from '../../../src/config/defaults.js'
import { buildRuntimeGroups, buildSourceRuntimeGroups } from '../../../src/core/runtime-groups.js'
import { buildSourceCatalog } from '../../../src/core/source-catalog.js'
import {
  emitGroupedDocument, emitSourceGroupedDocument, GroupedOutputError, mergeGroupedValues,
  parseGroupedDocument, readGroupedValue, renderGroupedMessage, renderSourceGroupedMessage,
  RuntimeValueSchema, serializeGroupedDocument, sourceRuntimeContainers, type RuntimeValue,
} from '../../../src/emitters/grouped.js'
import type { LexaflowConfig } from '../../../src/types/config.js'
import type { RuntimeGroup } from '../../../src/types/runtime-group.js'

function setup(input: unknown, configure: (config: LexaflowConfig) => void = () => {}) {
  const config: LexaflowConfig = { ...buildDefaultConfig(), sourceLocale: 'de', targetLocales: ['en'], outputDir: '/project/output' }
  configure(config)
  const catalog = buildSourceCatalog(input, { file: '/project/source.de.json', namespace: '' })
  const trees = new Map([[catalog.file, catalog.tree]])
  return { config, catalog, groups: buildRuntimeGroups(catalog.entries, trees, config), source: buildSourceRuntimeGroups(catalog.entries, trees, config) }
}

function values(groups: readonly RuntimeGroup[]): Map<string, string> {
  return new Map(groups.map(group => [group.id, renderSourceGroupedMessage(group)]))
}

function groupAt(groups: readonly RuntimeGroup[], path: (string | number)[]): RuntimeGroup {
  const group = groups.find(candidate => JSON.stringify(candidate.runtimeKey) === JSON.stringify(path))
  if (!group) throw new Error(`Missing test group ${JSON.stringify(path)}`)
  return group
}

describe('grouped runtime document codec', () => {
  it('retains exact runtime leaves without inventing plural or variant source intent', () => {
    const document = parseGroupedDocument('{"person_male_one":"One | Other","nested":{"0":"Object key"},"items":["Array value",null,42,false]}')
    expect(readGroupedValue(document, ['person_male_one'])).toEqual({ present: true, value: 'One | Other' })
    expect(readGroupedValue(document, ['nested', '0'])).toEqual({ present: true, value: 'Object key' })
    expect(readGroupedValue(document, ['items', 0])).toEqual({ present: true, value: 'Array value' })
    expect(readGroupedValue(document, ['items', 1])).toEqual({ present: true, value: null })
    expect(readGroupedValue(document, ['items', 2])).toEqual({ present: true, value: 42 })
    expect(readGroupedValue(document, ['items', 3])).toEqual({ present: true, value: false })
    expect(readGroupedValue(document, ['items', 4])).toEqual({ present: false })
    expect(parseGroupedDocument(serializeGroupedDocument(document))).toEqual(document)
  })

  it.each([null, 0, false, 'blocked'])('keeps occupied scalar ancestors distinct from absent leaves: %s', (value) => {
    const document = parseGroupedDocument(JSON.stringify({ panel: value }))
    expect(readGroupedValue(document, ['panel', 'title'])).toEqual({ present: true, value, blockedAt: ['panel'] })
    expect(readGroupedValue(document, ['absent', 'title'])).toEqual({ present: false })
    expect(readGroupedValue(value, ['title'])).toEqual({ present: true, value, blockedAt: [] })
  })

  it('distinguishes wrong object/array container types and literal dotted keys', () => {
    const document = parseGroupedDocument('{"items":["array"],"object":{"0":"object"},"nav.home":"literal","nav":{"home":"nested"}}')
    expect(readGroupedValue(document, ['items', '0'])).toMatchObject({ present: true, blockedAt: ['items'] })
    expect(readGroupedValue(document, ['object', 0])).toMatchObject({ present: true, blockedAt: ['object'] })
    expect(readGroupedValue(document, ['nav.home'])).toEqual({ present: true, value: 'literal' })
    expect(readGroupedValue(document, ['nav', 'home'])).toEqual({ present: true, value: 'nested' })
  })

  it.each(['', '{', 'null true', 'undefined', 'NaN', '[1,]'])('rejects invalid output serialization: %s', (content) => {
    expect(() => parseGroupedDocument(content)).toThrowError(GroupedOutputError)
    expect(() => parseGroupedDocument(content)).toThrow('OUTPUT_INVALID')
  })

  it('roundtrips prototype-like keys as data without changing object prototypes', () => {
    const document = parseGroupedDocument('{"__proto__":{"polluted":"data"},"constructor":{"prototype":"data"},"toString":"text"}')
    const output = parseGroupedDocument(serializeGroupedDocument(document))
    if (typeof output !== 'object' || output === null) throw new Error('Expected a document object')
    expect(Object.getPrototypeOf(output)).toBe(Object.prototype)
    expect(Object.hasOwn(output, '__proto__')).toBe(true)
    expect(readGroupedValue(output, ['__proto__', 'polluted'])).toEqual({ present: true, value: 'data' })
    expect(readGroupedValue({}, ['polluted'])).toEqual({ present: false })
    expect(readGroupedValue(output, ['constructor', 'prototype'])).toEqual({ present: true, value: 'data' })
  })

  it('rejects non-JSON values, cycles and sparse arrays instead of serializing null placeholders', () => {
    for (const value of [undefined, Number.NaN, Infinity, new Date()]) expect(RuntimeValueSchema.safeParse(value).success).toBe(false)
    const cyclic: { [key: string]: RuntimeValue } = {}
    cyclic.self = cyclic
    expect(() => serializeGroupedDocument(cyclic)).toThrow('Cyclic output')
    const sparse: RuntimeValue[] = []
    sparse.length = 2
    expect(() => serializeGroupedDocument(sparse)).toThrow('OUTPUT_INVALID')
  })

  it('sorts object keys recursively while retaining array ordering and deterministic bytes', () => {
    const first = parseGroupedDocument('{"z":[{"b":"B","a":"A"},"last"],"a":"first"}')
    const second = parseGroupedDocument('{"a":"first","z":[{"a":"A","b":"B"},"last"]}')
    expect(serializeGroupedDocument(first)).toBe(serializeGroupedDocument(second))
    expect(serializeGroupedDocument(first, { indent: 0 })).toBe('{"a":"first","z":[{"a":"A","b":"B"},"last"]}\n')
    expect(serializeGroupedDocument(first, { indent: 0, sortKeys: false })).toBe('{"z":[{"b":"B","a":"A"},"last"],"a":"first"}\n')
  })
})

describe('grouped output merging', () => {
  it('preserves missing candidates and all unknown existing leaves without source-language fallbacks', () => {
    const { groups } = setup({ a: 'Quelltext A', b: 'Quelltext B', c: 'Quelltext C' })
    const a = groupAt(groups, ['a'])
    const existing = parseGroupedDocument('{"b":"Hand edited","unknown":{"value":42,"array":[null,false]}}')
    const before = serializeGroupedDocument(existing)
    const result = parseGroupedDocument(emitGroupedDocument(groups, new Map([[a.id, 'Translated A']]), { existing }))
    expect(result).toEqual({ a: 'Translated A', b: 'Hand edited', unknown: { value: 42, array: [null, false] } })
    expect(readGroupedValue(result, ['c'])).toEqual({ present: false })
    expect(serializeGroupedDocument(existing)).toBe(before)
    expect(mergeGroupedValues(groups, new Map())).toEqual({})
  })

  it('merges dense arrays and numeric object keys without changing either container kind', () => {
    const { groups } = setup({ steps: ['Choose', 'Fold'], labels: { '0': 'Object zero' } })
    const existing = parseGroupedDocument('{"steps":["Keep first","Old second"],"labels":{"0":"Old zero","1":true}}')
    const second = groupAt(groups, ['steps', 1])
    const zero = groupAt(groups, ['labels', '0'])
    expect(mergeGroupedValues(groups, new Map([[second.id, 'New second'], [zero.id, 'New zero']]), { existing })).toEqual({
      steps: ['Keep first', 'New second'], labels: { '0': 'New zero', '1': true },
    })
    expect(mergeGroupedValues(groups, values(groups))).toEqual({ steps: ['Choose', 'Fold'], labels: { '0': 'Object zero' } })
  })

  it('rejects incomplete new arrays and leaves its original input untouched', () => {
    const { groups } = setup({ steps: ['Choose', 'Fold'] })
    const first = groupAt(groups, ['steps', 0])
    const existing = parseGroupedDocument('{"unrelated":"preserve"}')
    expect(() => mergeGroupedValues(groups, new Map([[first.id, 'First']]), { existing })).toThrow('GROUP_INCOMPLETE ["steps"]')
    expect(existing).toEqual({ unrelated: 'preserve' })
    expect(mergeGroupedValues(groups, values(groups), { existing })).toEqual({ unrelated: 'preserve', steps: ['Choose', 'Fold'] })
  })

  it('requires every new index for append but permits edits to existing indices independently', () => {
    const { groups } = setup({ steps: ['Choose', 'Fold', 'Send'] })
    const first = groupAt(groups, ['steps', 0])
    const second = groupAt(groups, ['steps', 1])
    const third = groupAt(groups, ['steps', 2])
    const existing = parseGroupedDocument('{"steps":["Manual"]}')
    expect(() => mergeGroupedValues(groups, new Map([[second.id, 'Second']]), { existing })).toThrow('GROUP_INCOMPLETE')
    expect(mergeGroupedValues(groups, new Map([[second.id, 'Second'], [third.id, 'Third']]), { existing })).toEqual({ steps: ['Manual', 'Second', 'Third'] })
    expect(mergeGroupedValues(groups, new Map([[first.id, 'Changed']]), { existing })).toEqual({ steps: ['Changed'] })
  })

  it('requires all descendant leaves of new catalog array items and nested arrays', () => {
    const { groups } = setup({ items: [{ title: 'Title', detail: 'Detail', steps: ['A', 'B'] }] })
    const title = groupAt(groups, ['items', 0, 'title'])
    const step = groupAt(groups, ['items', 0, 'steps', 0])
    expect(() => mergeGroupedValues(groups, new Map([[title.id, 'Title']]))).toThrow('GROUP_INCOMPLETE ["items"]')
    const existing = parseGroupedDocument('{"items":[{"title":"Manual","extra":true}]}')
    expect(() => mergeGroupedValues(groups, new Map([[step.id, 'First']]), { existing })).toThrow('GROUP_INCOMPLETE ["items",0,"steps"]')
    expect(mergeGroupedValues(groups, values(groups), { existing })).toEqual({ items: [{ title: 'Title', detail: 'Detail', steps: ['A', 'B'], extra: true }] })
  })

  it.each([null, 0, false, 'occupied'])('does not erase occupied invalid ancestors: %s', (occupied) => {
    const { groups } = setup({ panel: { title: 'Title' } })
    const existing = parseGroupedDocument(JSON.stringify({ panel: occupied }))
    expect(() => mergeGroupedValues(groups, values(groups), { existing })).toThrow('OUTPUT_COLLISION ["panel"]')
    expect(existing).toEqual({ panel: occupied })
  })

  it('refuses implicit removal of unknown descendant leaves during a container-to-message change', () => {
    const { groups } = setup({ panel: 'Title' })
    expect(() => mergeGroupedValues(groups, values(groups), { existing: { panel: { unknown: 'Keep' } } })).toThrow('explicit complete shape plan')
  })

  it('writes prototype-like message paths without prototype mutation', () => {
    const { groups } = setup(JSON.parse('{"__proto__":{"title":"Title"},"constructor":"Constructor"}'))
    const output = mergeGroupedValues(groups, values(groups))
    expect(readGroupedValue(output, ['__proto__', 'title'])).toEqual({ present: true, value: 'Title' })
    expect(readGroupedValue(output, ['constructor'])).toEqual({ present: true, value: 'Constructor' })
    expect(Object.getPrototypeOf(output)).toBe(Object.prototype)
    expect(Object.hasOwn({}, 'title')).toBe(false)
  })

  it('rejects unknown groups, duplicate definitions, cross-file groups and overlapping addresses', () => {
    const { groups } = setup({ panel: 'Title' })
    const panel = groupAt(groups, ['panel'])
    expect(() => mergeGroupedValues(groups, new Map([['unknown', 'text']]))).toThrow('UNKNOWN_GROUP')
    expect(() => mergeGroupedValues([...groups, panel], values(groups))).toThrow('OUTPUT_COLLISION')
    expect(() => mergeGroupedValues([...groups, { ...panel, id: 'other', outputPath: '/other.json' }], new Map())).toThrow('one output file')
    expect(() => mergeGroupedValues([...groups, { ...panel, id: 'other', runtimeKey: ['panel', 'title'] }], new Map())).toThrow('OUTPUT_COLLISION')
  })

  it('assembles only complete target members while leaving canonical opaque strings unchanged', () => {
    const { groups } = setup({ person: { '$male.$one': 'One', '$male.$other': 'Many', '$female.$one': 'One woman', '$female.$other': 'Many women' } })
    const male = groupAt(groups, ['person', 'male'])
    const female = groupAt(groups, ['person', 'female'])
    const members = new Map([...male.members, ...female.members].map(member => [member.id, member.entry.value]))
    const assembled = new Map(groups.map(group => [group.id, renderGroupedMessage(group, members)]))
    expect(mergeGroupedValues(groups, assembled)).toEqual({ person: { male: 'One | Many', female: 'One woman | Many women' } })
    members.delete(male.members[0]?.id ?? '')
    expect(() => renderGroupedMessage(male, members)).toThrow('GROUP_INCOMPLETE')
    const opaque = setup({ count: 'One | Other' }).groups[0]
    if (!opaque) throw new Error('Missing opaque group')
    expect(renderGroupedMessage(opaque, new Map(opaque.members.map(member => [member.id, 'Canonical one|Canonical other'])))).toBe('Canonical one|Canonical other')
  })
})

describe('source container scaffolds', () => {
  it('preserves empty objects/arrays and metadata-only containers, including catalog array items', () => {
    const input = { empty: {}, list: [], items: [{}, [], { empty: [], title: 'Hello {{name}}' }], guidance: { $context: 'Scope' } }
    const { source, catalog } = setup(input)
    const content = emitSourceGroupedDocument(source, [catalog.tree])
    expect(parseGroupedDocument(content)).toEqual({ empty: {}, list: [], items: [{}, [], { empty: [], title: 'Hello {name}' }], guidance: {} })
    expect(sourceRuntimeContainers([catalog.tree])).toContainEqual({ path: ['items'], kind: 'array' })
  })

  it('does not lose a source document consisting entirely of empty containers', () => {
    const { source, catalog } = setup({ empty: {}, nested: { items: [{}, []] } })
    expect(source).toEqual([])
    expect(parseGroupedDocument(emitSourceGroupedDocument(source, [catalog.tree]))).toEqual({ empty: {}, nested: { items: [{}, []] } })
  })

  it('flattens object segments around arrays while preserving array containers and empty items', () => {
    const { source, catalog } = setup({ panel: { list: [{ detail: { title: 'Title' }, empty: [] }, {}] } }, config => { config.output.flatKeys = true })
    expect(parseGroupedDocument(emitSourceGroupedDocument(source, [catalog.tree]))).toEqual({ 'panel.list': [{ 'detail.title': 'Title', empty: [] }, {}] })
    expect(() => emitSourceGroupedDocument(source, [catalog.tree], { flatKeys: false })).toThrow('same flat-key profile')
  })
})
