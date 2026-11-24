import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { buildSourceCatalog, parseSourceCatalog, SourceCatalogError } from '../../../src/core/source-catalog.js'
import { parseSourceFile, serializeSourceFile } from '../../../src/parsers/detect.js'
import { SourceEntrySchema, SourcePathSchema, SourceTreeSchema } from '../../../src/types/source-tree.js'
import type { TranslationEntry } from '../../../src/types/entry.js'

const options = { file: 'catalog.de.json', namespace: 'catalog', cwd: '/project' }
const fixtures = resolve(import.meta.dirname, '../../../../../tests/compat/fixtures')
const readFixture = (path: string) => readFileSync(resolve(fixtures, path), 'utf8')

function catalog(input: unknown) {
  return buildSourceCatalog(input, options)
}

function expectFailure(input: unknown, path: (string | number)[], code = 'SOURCE_INVALID') {
  let failure: unknown
  try {
    catalog(input)
  } catch (error) {
    failure = error
  }
  expect(failure).toBeInstanceOf(SourceCatalogError)
  if (!(failure instanceof SourceCatalogError)) throw new Error('Expected catalog rejection')
  expect(failure.code).toBe(code)
  expect(failure.sourcePath).toEqual(path)
  expect(failure.file).toBe('/project/catalog.de.json')
  expect(failure.message).toContain(`catalog.de.json:${JSON.stringify(path)}`)
}

describe('source catalog', () => {
  it('retains original keys, all container kinds and metadata without mutating input', () => {
    const input = {
      $context: 'Page',
      'heading.label': 'Heading',
      'heading.label.$note': 'Short title',
      steps: ['Choose', { title: 'Fold', tips: [['Smooth']] }],
      numeric: { '0': 'Object key' },
    }
    const before = structuredClone(input)
    const result = catalog(input)
    expect(input).toEqual(before)
    expect(result.tree).toMatchObject({
      kind: 'object',
      directives: { $context: 'Page', 'heading.label.$note': 'Short title' },
      children: {
        'heading.label': { kind: 'string', value: 'Heading' },
        steps: {
          kind: 'array',
          items: [
            { kind: 'string', value: 'Choose' },
            { kind: 'object', children: { tips: { kind: 'array', items: [{ kind: 'array' }] } } },
          ],
        },
        numeric: { kind: 'object', children: { '0': { kind: 'string', value: 'Object key' } } },
      },
    })
    expect(SourceTreeSchema.safeParse(result.tree).success).toBe(true)
    expect(result.entries).toContainEqual(expect.objectContaining({
      key: 'steps.1.tips.0.0', sourcePath: ['steps', 1, 'tips', 0, 0], value: 'Smooth',
    }))
    expect(result.entries).toContainEqual(expect.objectContaining({
      key: 'numeric.0', sourcePath: ['numeric', '0'], value: 'Object key',
    }))
    expect(result.entries).toContainEqual(expect.objectContaining({
      key: 'heading.label', sourcePath: ['heading.label'], note: 'Short title',
    }))
    const legacyCompatible: TranslationEntry[] = result.entries
    expect(legacyCompatible).toHaveLength(5)
  })

  it('resolves root, nested and flat-prefix contexts, overrides and immediate variant examples', () => {
    const result = catalog({
      $context: 'Root\n',
      $example: 'Root example',
      'panel.$context': 'Panel',
      'panel.title': 'Title',
      panel: {
        form: {
          $contextOverride: 'Form\n',
          $example: 'Form example',
          name: { $value: 'Name', $context: 'Field\n', $example: '' },
          count: { $one: 'One', $other: 'Many' },
          plain: 'Plain',
          list: [{ $context: 'Item', title: 'Title' }],
        },
      },
    })
    expect(result.entries).toContainEqual(expect.objectContaining({ key: 'panel.title', context: 'Root > Panel' }))
    expect(result.entries).toContainEqual(expect.objectContaining({ key: 'panel.form.name', context: 'Form > Field', example: '' }))
    expect(result.entries).toContainEqual(expect.objectContaining({ key: 'panel.form.count', example: 'Form example', context: 'Form', pluralForm: 'one' }))
    expect(result.entries.find(entry => entry.key === 'panel.form.plain')?.example).toBeUndefined()
    expect(result.entries).toContainEqual(expect.objectContaining({ key: 'panel.form.list.0.title', context: 'Form > Item' }))
    const custom = buildSourceCatalog({ $context: 'Root', child: { $context: 'Child', label: 'Text' } }, { ...options, contextSeparator: ' / ' })
    expect(custom.entries[0]?.context).toBe('Root / Child')
  })

  it('preserves internal newlines in YAML context blocks and trims each inherited boundary', () => {
    const yaml = [
      '$context: |', '  Page background', '  More details',
      'panel:', '  $context: |', '    Panel heading', '  title: Title',
    ].join('\n')
    const result = parseSourceCatalog('source.yaml', yaml, { namespace: '', contextSeparator: ' / ' })
    expect(result.entries).toMatchObject([{ key: 'panel.title', context: 'Page background\nMore details / Panel heading' }])
  })

  it('retains all metadata on every message kind including empty strings and false raw flags', () => {
    const result = catalog({
      message: {
        $value: '', $zero: 'Zero', $one: 'One', $two: 'Two', $few: 'Few', $many: 'Many', $other: 'Other',
        $male: 'Male', $female: 'Female', $neutral: 'Neutral',
        '$male.$one': 'One male', '$female.$other': 'Many female', '$neutral.$two': 'Two neutral',
        $context: '', $contextOverride: 'Override', $example: '', $note: '', $maxLength: 12, $raw: false,
      },
      copy: { $value: 'Moonbeam', $raw: true },
    })
    expect(result.entries.filter(entry => entry.key === 'message')).toHaveLength(13)
    for (const entry of result.entries.filter(entry => entry.key === 'message')) {
      expect(entry).toMatchObject({ context: 'Override', example: '', note: '', maxLength: 12, isRaw: false })
      expect(SourceEntrySchema.safeParse(entry).success).toBe(true)
    }
    expect(result.entries).toContainEqual(expect.objectContaining({ key: 'copy', isRaw: true }))
  })

  it('supports flat directives and preserves each exact directive path', () => {
    const result = catalog({
      'person.$value': 'Person',
      'person.$male.$one': 'One male',
      'person.$male.$other': 'Many males',
      'person.$female': 'Female',
      'person.$context': 'Members',
      'person.$contextOverride': 'Roster',
      'person.$example': 'A member',
      'person.$note': 'Use inclusive wording',
      'person.$maxLength': 25,
      'person.$raw': true,
    })
    expect(result.entries).toHaveLength(4)
    expect(result.entries).toContainEqual(expect.objectContaining({
      key: 'person', baseKey: 'person', value: 'One male', pluralForm: 'one', contextVariant: 'male', sourcePath: ['person.$male.$one'],
    }))
    for (const entry of result.entries) {
      expect(entry).toMatchObject({ context: 'Roster', example: 'A member', note: 'Use inclusive wording', maxLength: 25, isRaw: true })
    }
  })

  it.each(['male', 'female', 'neutral'])('preserves every %s-plus-plural combination', gender => {
    const forms = ['zero', 'one', 'two', 'few', 'many', 'other']
    const nested = Object.fromEntries(forms.map(form => [`$${gender}.$${form}`, `${gender} ${form}`]))
    const flat = Object.fromEntries(forms.map(form => [`person.$${gender}.$${form}`, `${gender} ${form}`]))
    const expected = forms.map(form => expect.objectContaining({
      key: 'person', value: `${gender} ${form}`, contextVariant: gender, pluralForm: form,
    }))
    expect(catalog({ person: nested }).entries).toEqual(expected)
    expect(catalog(flat).entries).toEqual(expected)
  })

  it('resolves guidance once for an empty literal key', () => {
    expect(catalog({ $context: 'Root', '': 'Text' }).entries[0]?.context).toBe('Root')
  })

  it.each([
    ['$context', 3], ['$contextOverride', false], ['$example', []], ['$note', null],
    ['$maxLength', 0], ['$maxLength', 1.5], ['$maxLength', '10'], ['$maxLength', Infinity], ['$raw', 'true'],
    ['$value', 2], ['$one', null], ['$male', { $one: 'One' }], ['$male.$one', false],
  ])('rejects invalid %s in nested and suffix forms', (directive, invalid) => {
    expectFailure({ label: { [directive]: invalid } }, ['label', directive])
    expectFailure({ [`label.${directive}`]: invalid }, [`label.${directive}`])
  })

  it.each([
    '$typo', '$male.$typo', '$other.$male', '$male.$one.$other', '$value.extra',
    '$male.xone', '$female.aother', '$neutral.other', '$male.one', '$female._other',
    '$male.$$one', '$female.＄other', '$neutral.', '$male.$one.extra',
  ])('rejects unknown directive %s', directive => {
    expectFailure({ label: { [directive]: 'Text' } }, ['label', directive])
    expectFailure({ [`label.${directive}`]: 'Text' }, [`label.${directive}`])
    expectFailure({ [directive]: 'Text' }, [directive])
  })

  it.each([null, 7, false, undefined, () => 'Text', new Date(), new Map()])('rejects unsupported leaf %#', value => {
    expectFailure({ label: value }, ['label'])
    expectFailure({ steps: ['A', value] }, ['steps', 1])
  })

  it.each([null, 7, false, 'Text', [], new Date()])('rejects a non-object document %#', input => {
    expectFailure(input, [])
  })

  it('rejects sparse and cyclic arrays at their exact index', () => {
    const sparse: unknown[] = ['A', 'B']
    delete sparse[0]
    expectFailure({ steps: sparse }, ['steps', 0])
    const cycle: unknown[] = []
    cycle.push(cycle)
    expectFailure({ steps: cycle }, ['steps', 0])
    const object: Record<string, unknown> = {}
    object.child = object
    expectFailure({ section: object }, ['section', 'child'])
  })

  it.each([
    [{ 'panel.title': 'A', panel: { title: 'B' } }, ['panel', 'title']],
    [{ panel: { title: 'A' }, 'panel.title': 'B' }, ['panel.title']],
    [{ label: 'A', 'label.$value': 'B' }, ['label.$value']],
    [{ person: { '$male.$one': 'A' }, 'person.$male.$one': 'B' }, ['person.$male.$one']],
    [{ steps: ['A'], 'steps.0': 'B' }, ['steps.0']],
    [{ 'label.$context': 'A', label: { $context: 'B', $value: 'Text' } }, ['label', '$context']],
  ])('rejects normalized identity or metadata collisions %#', (input, path) => {
    expectFailure(input, path, 'SOURCE_COLLISION')
  })

  it('does not inherit notes, raw or length constraints onto unrelated descendants', () => {
    const result = catalog({
      branch: { $context: 'Branch', $note: 'Own note', $raw: true, $maxLength: 1, $example: 'Own example', child: 'Text' },
    })
    expect(result.entries[0]).toMatchObject({ context: 'Branch' })
    expect(result.entries[0]?.note).toBeUndefined()
    expect(result.entries[0]?.example).toBeUndefined()
    expect(result.entries[0]?.maxLength).toBeUndefined()
    expect(result.entries[0]?.isRaw).toBeUndefined()
  })

  it('supports empty containers and safe special object keys', () => {
    const input: unknown = JSON.parse('{"__proto__":"Prototype label","constructor":"Constructor label","empty":[],"branch":{}}')
    const result = catalog(input)
    expect(result.entries.map(entry => entry.key)).toEqual(['__proto__', 'constructor'])
    expect(result.tree).toMatchObject({ kind: 'object', children: { empty: { kind: 'array', items: [] }, branch: { kind: 'object', children: {} } } })
    if (result.tree.kind !== 'object') throw new Error('Expected object tree')
    expect(Object.hasOwn(result.tree.children, '__proto__')).toBe(true)
    expect(Object.getPrototypeOf(result.tree.children)).toBe(Object.prototype)
    expect(SourceTreeSchema.parse(result.tree)).toEqual(result.tree)
    expect(catalog({}).entries).toEqual([])
  })

  it('rejects every shared invalid-source fixture with its declared path', () => {
    const fixture = z.object({ cases: z.array(z.object({
      id: z.string(), source: z.unknown(), errorPath: SourcePathSchema,
      mutation: z.object({ operation: z.literal('delete-index'), path: z.tuple([z.literal('steps'), z.literal(0)]) }).optional(),
    })) }).parse(JSON.parse(readFixture('scenarios/invalid-source.json')))
    for (const item of fixture.cases) {
      let source = item.source
      if (item.mutation) {
        const mutable = z.object({ steps: z.array(z.unknown()) }).parse(source)
        delete mutable.steps[0]
        source = mutable
      }
      expectFailure(source, item.errorPath, item.id === 'flat-nested-collision' ? 'SOURCE_COLLISION' : 'SOURCE_INVALID')
    }
  })

  it.each(['json', 'json5', 'yaml'])('roundtrips equivalent %s source without dropping guidance', extension => {
    const file = `formats/equivalent.de.${extension}`
    const content = readFixture(file)
    const parsed = parseSourceCatalog(file, content, { namespace: 'panel', cwd: fixtures })
    const expected: unknown = JSON.parse(readFixture('formats/expected.entries.json'))
    expect(parsed.entries.map(({ key, namespace, value, context, note, maxLength }) => ({
      key, namespace, value, ...(context !== undefined && { context }), ...(note !== undefined && { note }), ...(maxLength !== undefined && { maxLength }),
    }))).toEqual(expected)
    const serialized = serializeSourceFile(file, parseSourceFile(file, content))
    expect(parseSourceCatalog(file, serialized, { namespace: 'panel', cwd: fixtures })).toEqual(parsed)
  })

  it.each([
    ['catalog/lexaflow.de.json', ''],
    ['catalog/account.de.yaml', 'account'],
    ['catalog/workshop.de.json5', 'workshop'],
  ])('validates the shared %s catalog with explicit namespace', (file, namespace) => {
    const result = parseSourceCatalog(file, readFixture(file), { namespace, cwd: fixtures })
    expect(result.namespace).toBe(namespace)
    expect(result.file).toBe(resolve(fixtures, file))
    expect(result.entries.length).toBeGreaterThan(0)
    expect(result.entries.every(entry => entry.namespace === namespace && entry.file === result.file)).toBe(true)
  })

  it.each([
    ['source.json', 'null'], ['source.json5', '["Text"]'], ['source.yaml', 'null'],
    ['source.yml', '- Text'], ['source.json', '{'], ['source.json5', '{ broken'],
    ['source.yaml', 'name: ['], ['source.txt', 'Text'],
  ])('rejects malformed/unsupported %s document %#', (file, content) => {
    expect(() => parseSourceCatalog(file, content, { namespace: '', cwd: '/project' })).toThrow(SourceCatalogError)
  })

  it('accepts empty source documents consistently with existing parsers', () => {
    for (const extension of ['json', 'json5', 'yaml', 'yml']) {
      expect(parseSourceCatalog(`source.${extension}`, ' \n', { namespace: '' }).entries).toEqual([])
    }
  })

  it('accepts a JSON BOM and preserves YAML multiline text and guidance', () => {
    expect(parseSourceCatalog('source.json', '\uFEFF{"label":"Text"}', { namespace: '' }).entries[0]?.value).toBe('Text')
    const yaml = '$context: |\n  Page context\n  More guidance\nlabel: |+\n  First line\n  Second line\n\n'
    const result = parseSourceCatalog('source.yaml', yaml, { namespace: '' })
    expect(result.entries[0]?.value).toBe('First line\nSecond line\n\n')
    expect(result.entries[0]?.context).toBe('Page context\nMore guidance')
  })
})
