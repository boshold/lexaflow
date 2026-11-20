import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createEngine } from '../../src/api/engine.js'
import { checkLocale } from '../../src/core/qa.js'
import { I18nextEmitter } from '../../src/emitters/i18next.js'
import type { LexaflowConfigInput } from '../../src/api/define-config.js'
import type { TranslationEntry } from '../../src/types/entry.js'
import { testEntry } from '../support/entry.js'

const fixture = join(import.meta.dirname, '../fixtures/leftover')

describe('leftover check on a fixture project', () => {
  it('finds exactly the planted source-language words in fr and tr', async () => {
    const config: LexaflowConfigInput = {
      sourceLocale: 'de',
      targetLocales: ['fr', 'tr'],
      sourceFiles: ['source/common.json'],
      outputFormat: 'i18next',
      outputDir: join(fixture, 'locales'),
      lockFile: join(fixture, '.lexaflow-lock.json'),
      adapter: 'ai',
      ai: { glossary: { fr: { 'Lexaflow Cloud': 'Lexaflow Cloud' }, tr: { 'Lexaflow Cloud': 'Lexaflow Cloud' } } },
    }
    vi.spyOn(process, 'cwd').mockReturnValue(fixture)
    const engine = createEngine(config)
    const result = await engine.qa()
    const leftovers = (findings: typeof result.findings) => findings
      .filter(finding => finding.check === 'leftover')
      .map(finding => [finding.locale, finding.key, finding.severity, finding.message])
      .sort()

    expect(leftovers(result.findings)).toEqual([
      ['fr', 'data.save', 'info', 'source-language words: Aenderungen'],
      ['fr', 'delivery.edit', 'info', 'source-language words: Lieferung'],
      ['tr', 'delivery.list', 'info', 'source-language words: Lieferungen'],
      ['tr', 'orders.overview', 'info', 'source-language words: Uebersicht, Auftraege'],
    ])
    expect(result.checked).toEqual({ fr: 14, tr: 14 })

    // --keys only filters the report; the index still uses every entry of the locale
    const filtered = await engine.qa({ keys: 'delivery.*' })
    expect(leftovers(filtered.findings)).toEqual(leftovers(result.findings).filter(([, key]) => key?.startsWith('delivery.')))
    expect(filtered.checked).toEqual({ fr: 2, tr: 2 })
    // tr uses "Status" for "Zustand" (status.state), so it is a Turkish word, also when status.state is filtered out
    expect(leftovers((await engine.qa({ keys: 'status.active' })).findings)).toEqual([])
    vi.restoreAllMocks()
  })
})

describe('leftover check runtime', () => {
  const words = ['Kran', 'Gabel', 'Lieferung', 'bearbeiten', 'anzeigen', 'Rechnung', 'Übersicht', 'speichern', 'Auftrag', 'Lager']
  function check(count: number) {
    const entries: TranslationEntry[] = Array.from({ length: count }, (_, index) => testEntry({
      key: `key${index}`,
      namespace: 'common',
      value: `${words[index % 10]} ${words[(index * 7) % 10]} ${words[(index * 3) % 10]} Nummer ${index}`,
    }))
    const outputs = new Map(entries.map((entry, index) => [`common::${entry.key}::::`, index % 50 === 0 ? `Afficher ${entry.value}` : `Valeur traduite numéro ${index}`]))
    const start = performance.now()
    const result = checkLocale(entries, outputs, {
      sourceLocale: 'de',
      targetLocale: 'fr',
      sourceInterpolation: { prefix: '{', suffix: '}' },
      output: new I18nextEmitter().getInterpolationConfig(),
      pipePlurals: 'source',
      glossary: {},
      qa: {},
    })
    return { result, elapsed: performance.now() - start }
  }

  // Scales linearly: 10x the values take about 10x the time; a quadratic index would take 100x. Measured in one
  // process, so machine load affects both runs alike.
  it('checks 100,000 values in time linear to 10,000', () => {
    const small = Math.min(check(10_000).elapsed, check(10_000).elapsed)
    const { result, elapsed } = check(100_000)
    expect(result.checked).toBe(100_000)
    expect(result.findings.filter(finding => finding.check === 'leftover')).toHaveLength(2_000)
    expect(elapsed / small).toBeLessThan(30)
    console.info(`leftover: 100,000 values in ${Math.round(elapsed)} ms, ${(elapsed / small).toFixed(1)}x 10,000`)
  }, 120_000)
})
