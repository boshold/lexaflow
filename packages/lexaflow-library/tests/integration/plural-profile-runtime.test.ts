import { describe, expect, it } from 'vitest'
import { createI18n } from 'vue-i18n'
import { buildDefaultConfig } from '../../src/config/defaults.js'
import { buildRuntimeGroups, buildSourceRuntimeGroups, groupInputHash } from '../../src/core/runtime-groups.js'
import { buildSourceCatalog } from '../../src/core/source-catalog.js'
import { collapseEqualPipeForms, splitPipePluralForms } from '../../src/core/tokenizer.js'
import { pluralRulesFor } from '../../src/plural-rules.js'
import type { LexaflowConfig } from '../../src/types/config.js'
import type { PluralForm } from '../../src/types/entry.js'
import type { RuntimeGroup } from '../../src/types/runtime-group.js'

const counts = [0, 1, 2, 5, 22, 0.5, 1.5]

function groupList(input: unknown, config: LexaflowConfig, source = false): RuntimeGroup[] {
  const catalog = buildSourceCatalog(input, { file: '/project/source.json', namespace: '' })
  const trees = new Map([[catalog.file, catalog.tree]])
  return source ? buildSourceRuntimeGroups(catalog.entries, trees, config) : buildRuntimeGroups(catalog.entries, trees, config)
}

function first(groups: readonly RuntimeGroup[]): RuntimeGroup {
  const group = groups[0]
  if (!group) throw new Error('Missing runtime group')
  return group
}

function copySource(group: RuntimeGroup): string {
  if (group.members[0]?.entry.pluralForm !== undefined) return group.members.map(member => member.entry.value).join(' | ')
  const value = group.members[0]?.entry.value
  if (value === undefined) throw new Error('Missing source value')
  const parts = splitPipePluralForms(value)
  return group.render.sourceFormIndices?.map((index) => {
    const part = parts[index]
    if (part === undefined) throw new Error('Invalid source form index')
    return part.trim()
  }).join(' | ') ?? value
}

function rendered(locale: string, messages: Record<string, string>, rules: ReturnType<typeof pluralRulesFor>, keys: readonly string[]): Record<string, string[]> {
  const i18n = createI18n({ legacy: false, locale, messages: { [locale]: messages }, pluralRules: rules, missingWarn: false, fallbackWarn: false })
  try {
    return Object.fromEntries(keys.map(key => [key, counts.map(count => i18n.global.t(key, count))]))
  } finally {
    i18n.dispose()
  }
}

describe('CLDR group profiles with real Vue rendering', () => {
  for (const locale of ['cs', 'sk', 'pl', 'ru', 'ar', 'pl-PL', 'cs-CZ']) {
    for (const decimals of ['last', 'cldr']) {
      it(`${locale}/${decimals}: maps regular, leading-zero and collapsed values`, () => {
        if (decimals !== 'last' && decimals !== 'cldr') throw new Error('Invalid decimal fixture')
        const config = buildDefaultConfig()
        config.sourceLocale = 'de'
        config.targetLocales = [locale]
        config.output.pipePlurals = 'cldr'
        config.output.pluralDecimals = decimals
        const ordinary = first(groupList({ value: { $one: 'one', $other: 'other' } }, config))
        const zero = first(groupList({ value: { $zero: 'zero', $one: 'one', $other: 'other' } }, config))
        const messages = { ordinary: ordinary.requiredForms.join('|'), zero: zero.requiredForms.join(' | '), collapsed: collapseEqualPipeForms('same | same | same') }
        const rules = decimals === 'cldr' ? pluralRulesFor([locale]) : pluralRulesFor([locale], undefined, { decimals })
        const result = rendered(locale, messages, rules, ['ordinary', 'zero', 'collapsed'])
        const select = new Intl.PluralRules(locale)
        const expected = (forms: readonly PluralForm[], count: number): string => {
          if (forms[0] === 'zero' && count === 0) return 'zero'
          const category = select.select(count)
          const last = forms.at(-1)
          if (!last) throw new Error('Empty expected profile')
          return forms.includes(category) ? category : last
        }
        expect(result.ordinary).toEqual(counts.map(count => expected(ordinary.requiredForms, count)))
        expect(result.zero).toEqual(counts.map(count => expected(zero.requiredForms, count)))
        expect(result.collapsed).toEqual(counts.map(() => 'same'))
      })
    }
  }

  it('uses the final form for omitted override categories even with a leading zero', () => {
    const config = buildDefaultConfig()
    config.sourceLocale = 'de'
    config.targetLocales = ['cs']
    config.output.pipePlurals = 'cldr'
    config.output.pluralForms = { cs: ['one', 'other'] }
    const group = first(groupList({ value: { $zero: 'zero', $other: 'other' } }, config))
    expect(group.requiredForms).toEqual(['zero', 'one', 'other'])
    expect(rendered('cs', { value: group.requiredForms.join('|') }, pluralRulesFor(['cs'], config.output.pluralForms), ['value']).value)
      .toEqual(['zero', 'one', 'other', 'other', 'other', 'other', 'other'])
  })

  it('canonicalizes zero-first overrides consistently with and without an explicit source zero', () => {
    const config = buildDefaultConfig()
    config.sourceLocale = 'de'
    config.targetLocales = ['pl']
    config.output.pipePlurals = 'cldr'
    config.output.pluralForms = { pl: ['many', 'zero', 'one', 'few'] }
    const groups = groupList({ explicit: { $zero: 'z', $other: 'o' }, implicit: { $one: 'one', $other: 'other' } }, config)
    expect(groups.map(group => group.requiredForms)).toEqual([['zero', 'many', 'one', 'few'], ['zero', 'many', 'one', 'few']])
    const messages = Object.fromEntries(groups.map(group => [String(group.runtimeKey[0]), group.requiredForms.join(' | ')]))
    const result = rendered('pl', messages, pluralRulesFor(['pl'], config.output.pluralForms), ['explicit', 'implicit'])
    expect(result.explicit).toEqual(['zero', 'one', 'few', 'many', 'few', 'few', 'few'])
    expect(result.implicit).toEqual(result.explicit)
  })

  it('expands one-form count signals but never invents application-only count intent', () => {
    const config = buildDefaultConfig()
    config.sourceLocale = 'de'
    config.targetLocales = ['cs']
    config.output.pipePlurals = 'cldr'
    const groups = groupList({ count: '{{count}} selected', plain: 'Selected' }, config)
    const count = groups.find(group => group.runtimeKey[0] === 'count')
    const plain = groups.find(group => group.runtimeKey[0] === 'plain')
    expect(count?.render.targetForms).toBe(3)
    expect(count?.render.sourceFormIndices).toEqual([0, 0, 0])
    expect(plain?.render.targetForms).toBe(1)
    expect(plain?.countMessage).toBe(false)
    config.output.countVariables = []
    expect(first(groupList({ value: '{{count}} selected' }, config)).render.targetForms).toBe(1)
  })
})

describe('canonical source profiles with real Vue rendering', () => {
  it('distinguishes sparse zero/other and one/other messages in the same runtime', () => {
    const config = buildDefaultConfig()
    config.sourceLocale = 'de'
    config.targetLocales = ['pl']
    config.output.pluralForms = { de: ['many', 'other'], pl: ['many', 'one', 'few'] }
    const input = { zero: { $zero: 'none', $other: 'several' }, ordinary: { $one: 'single', $other: 'several' } }
    for (const source of [false, true]) {
      const groups = groupList(input, config, source)
      const locale = source ? 'de' : 'pl'
      const messages = Object.fromEntries(groups.map(group => [String(group.runtimeKey[0]), copySource(group)]))
      expect(groups.find(group => group.runtimeKey[0] === 'zero')?.requiredForms).toEqual(['zero', 'one', 'other'])
      const result = rendered(locale, messages, pluralRulesFor([locale], config.output.pluralForms, { mode: 'source', decimals: 'last' }), ['zero', 'ordinary'])
      expect(result.zero).toEqual(['none', 'several', 'several', 'several', 'several', 'several', 'several'])
      expect(result.ordinary).toEqual(['several', 'single', 'several', 'several', 'several', 'several', 'several'])
    }
  })

  it('preserves Czech opaque count layouts and refuses ambiguous named categories until CLDR is selected', () => {
    const config = buildDefaultConfig()
    config.sourceLocale = 'cs'
    config.targetLocales = ['pl']
    config.output.pluralDecimals = 'last'
    const named = { named: { $one: 'single', $few: 'few', $other: 'several' } }
    const input = { opaque: 'none|single|several', two: 'single|several', constant: 'same' }
    for (const source of [false, true]) {
      const groups = groupList(input, config, source)
      const locale = source ? 'cs' : 'pl'
      const messages = Object.fromEntries(groups.map(group => [String(group.runtimeKey[0]), copySource(group)]))
      expect(groups.find(group => group.runtimeKey[0] === 'opaque')?.render.sourceFormIndices).toEqual([0, 1, 2])
      expect(groups.find(group => group.runtimeKey[0] === 'two')?.render.sourceFormIndices).toEqual([0, 1])
      const result = rendered(locale, messages, pluralRulesFor([locale], undefined, { mode: 'source', decimals: 'last' }), ['opaque', 'two', 'constant'])
      expect(result.opaque).toEqual(['none', 'single', 'several', 'several', 'several', 'several', 'several'])
      expect(result.two).toEqual(['several', 'single', 'several', 'several', 'several', 'several', 'several'])
      expect(result.constant).toEqual(counts.map(() => 'same'))
      expect(() => groupList(named, config, source)).toThrow('use CLDR mode')
    }
    config.output.pipePlurals = 'cldr'
    const source = first(groupList(named, config, true))
    expect(rendered('cs', { named: copySource(source) }, pluralRulesFor(['cs'], undefined, { decimals: 'last' }), ['named']).named)
      .toEqual(['several', 'single', 'few', 'several', 'several', 'several', 'several'])
  })

  it('refuses unsupported layouts before provider work with source paths and actionable guidance', () => {
    const config = buildDefaultConfig()
    config.sourceLocale = 'de'
    config.targetLocales = ['pl']
    expect(() => groupList({ value: 'a|b|c|d' }, config)).toThrow('structured categories or CLDR mode')
    expect(() => groupList({ value: { $few: 'few', $other: 'other' } }, config)).toThrow('use CLDR mode')
    expect(() => pluralRulesFor(['pl'], undefined, { mode: 'source' }).pl?.(1, 4)).toThrow('at most three forms')
  })

  it('hashes the semantic source mapping recipe', () => {
    const config = buildDefaultConfig()
    config.sourceLocale = 'cs'
    config.targetLocales = ['pl']
    const group = first(groupList({ value: 'single|several' }, config))
    const changed = structuredClone(group)
    changed.render.sourceFormIndices = [1, 0]
    expect(groupInputHash(changed)).not.toBe(groupInputHash(group))
  })
})
