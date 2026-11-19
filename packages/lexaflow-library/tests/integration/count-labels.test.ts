import { describe, expect, it } from 'vitest'
import { createI18n } from 'vue-i18n'
import { buildDefaultConfig } from '../../src/config/defaults.js'
import { countMessageHints } from '../../src/core/count-hints.js'
import { buildRuntimeGroups, groupInputHash } from '../../src/core/runtime-groups.js'
import { buildSourceCatalog } from '../../src/core/source-catalog.js'
import { pluralRulesFor } from '../../src/plural-rules.js'
import type { LexaflowConfig } from '../../src/types/config.js'
import type { RuntimeGroup } from '../../src/types/runtime-group.js'

const counts = [0, 1, 2, 5]

function setup(source: unknown, locale = 'es') {
  const config: LexaflowConfig = { ...buildDefaultConfig(), sourceLocale: 'en', targetLocales: [locale], outputDir: '/project/out' }
  config.interpolation = { prefix: '{', suffix: '}' }
  config.output.pipePlurals = 'cldr'
  const catalog = buildSourceCatalog(source, { namespace: '', file: '/project/source.json' })
  const trees = new Map([[catalog.file, catalog.tree]])
  const build = (hints?: ReadonlySet<string>) => buildRuntimeGroups(catalog.entries, trees, config, hints)
  return { config, build }
}

function byKey(groups: readonly RuntimeGroup[]): Record<string, RuntimeGroup> {
  return Object.fromEntries(groups.map(group => [group.runtimeKey.join('.'), group]))
}

/** `$t(key, count)` and `$t(key, { count })`, as an app calls a count message or a count label */
function render(locale: string, message: string): { positional: string[]; named: string[] } {
  const i18n = createI18n({ legacy: false, locale, messages: { [locale]: { message } }, pluralRules: pluralRulesFor([locale], undefined, { decimals: 'last' }), missingWarn: false, fallbackWarn: false })
  try {
    return {
      positional: counts.map(count => i18n.global.t('message', count)),
      named: counts.map(count => i18n.global.t('message', { count })),
    }
  } finally {
    i18n.dispose()
  }
}

describe('display-only count labels', () => {
  const source = {
    loans: 'Loans ({count})',
    colon: 'Loans: {count}',
    trailing: 'Late returns ({count}):',
    items: '{count} items',
    cart: 'Cart ({count} items)',
    shelf: { $value: 'Shelf {n}', $countMessage: false },
    forced: { $value: 'Renewals ({count})', $countMessage: true },
  }

  it('keeps a label one form, real count text a count message, and follows $countMessage', () => {
    const groups = byKey(setup(source).build())
    const shape = (key: string) => [groups[key]?.countMessage, groups[key]?.render.targetForms]
    expect(shape('loans')).toEqual([false, 1])
    expect(shape('colon')).toEqual([false, 1])
    expect(shape('trailing')).toEqual([false, 1])
    expect(shape('shelf')).toEqual([false, 1])
    expect(shape('items')[0]).toBe(true)
    expect(shape('cart')[0]).toBe(true)
    expect(shape('forced')[0]).toBe(true)
    expect(shape('items')[1]).toBeGreaterThan(1)
  })

  it('shows the number for 0, 1, 2 and 5 in the one-form label, which the singleton one form drops', () => {
    expect(render('es', 'Préstamos ({count})')).toEqual({
      positional: ['Préstamos (0)', 'Préstamos (1)', 'Préstamos (2)', 'Préstamos (5)'],
      named: ['Préstamos (0)', 'Préstamos (1)', 'Préstamos (2)', 'Préstamos (5)'],
    })
    // The count-message expansion (es: one, other) lets the one form omit the count: 1 renders without a number
    expect(render('es', 'Préstamo | Préstamos ({count})')).toEqual({
      positional: ['Préstamos (0)', 'Préstamo', 'Préstamos (2)', 'Préstamos (5)'],
      named: ['Préstamos (0)', 'Préstamo', 'Préstamos (2)', 'Préstamos (5)'],
    })
  })

  it('ignores an earlier plural target of a label as a count hint', () => {
    const { config, build } = setup({ loans: 'Loans ({count})', plain: 'Loans' })
    const hints = countMessageHints(build(), () => ({ loans: 'Préstamo | Préstamos ({count})', plain: 'Préstamo | Préstamos' }), config)
    const groups = byKey(build(hints))
    expect(groups.loans?.countMessage).toBe(false)
    expect(groups.plain?.countMessage).toBe(true)
  })

  it('changes the input hash only where the count message flag changes', () => {
    const plain = byKey(setup({ items: '{count} items', loans: 'Loans ({count})' }).build())
    const marked = byKey(setup({ items: { $value: '{count} items', $countMessage: true }, loans: { $value: 'Loans ({count})', $countMessage: true } }).build())
    expect(groupInputHash(marked.items!)).toBe(groupInputHash(plain.items!))
    expect(groupInputHash(marked.loans!)).not.toBe(groupInputHash(plain.loans!))
  })

  it('rejects $countMessage: false on a value with plural forms', () => {
    expect(() => setup({ pipe: { $value: 'One item | {count} items', $countMessage: false } }).build()).toThrow('$countMessage: false needs a one-form value')
    expect(() => setup({ forms: { $one: 'One item', $other: '{count} items', $countMessage: false } }).build()).toThrow()
  })
})
