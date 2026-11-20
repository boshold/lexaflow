import { describe, expect, it } from 'vitest'
import { buildRuntimeGroups, canonicalInputJson } from '../../../src/core/runtime-groups.js'
import { buildSourceCatalog } from '../../../src/core/source-catalog.js'
import { buildDefaultConfig } from '../../../src/config/defaults.js'
import { canonicalJson } from '../../../src/utils/identity.js'

describe('canonicalInputJson', () => {
  it.each([
    null, true, 0, -0, 1.5e300, 'x "\\', [], {}, [1, [2, { b: 1, a: [null] }]],
    { z: 1, a: { y: 'é', ä: 2, A: 3, __proto__: null }, '': [] }, JSON.parse('{"__proto__":{"x":1},"b":2}'),
  ])('matches canonicalJson for %j', value => {
    expect(canonicalInputJson(value)).toBe(canonicalJson(value))
  })

  it.each([undefined, Number.NaN, Number.POSITIVE_INFINITY, [undefined], { a: undefined }, new Date(0), new Map(), () => 1, Symbol('s')])('rejects %s like canonicalJson', value => {
    expect(() => canonicalJson(value)).toThrow()
    expect(() => canonicalInputJson(value)).toThrow()
  })

  it('matches canonicalJson on real runtime group inputs', () => {
    const catalog = buildSourceCatalog({
      plain: 'Hello {{name}}', count: { $one: '{{count}} item', $other: '{{count}} items' }, list: ['a', { b: 'c' }],
      welcome: { $male: 'Hi man', $female: 'Hi woman', $context: 'Greeting', $maxLength: 20 },
    }, { namespace: 'ns', file: '/project/source.json' })
    const config = { ...buildDefaultConfig(), sourceLocale: 'en', targetLocales: ['de', 'pl'], outputDir: '/project/out' }
    for (const group of buildRuntimeGroups(catalog.entries, new Map([[catalog.file, catalog.tree]]), config)) {
      expect(canonicalInputJson(group)).toBe(canonicalJson(group))
    }
  })
})
