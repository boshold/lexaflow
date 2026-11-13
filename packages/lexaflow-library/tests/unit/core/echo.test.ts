import { describe, expect, it } from 'vitest'
import { detectEcho, isExactEcho, unchangedWordShare } from '../../../src/core/echo.js'
import type { EchoOptions } from '../../../src/core/echo.js'

function options(rawSource: string, overrides: Partial<EchoOptions> = {}): EchoOptions {
  return { sourceLocale: 'de', targetLocale: 'es', threshold: 0.8, allowlist: [], glossary: {}, rawSource, ...overrides }
}

function echo(source: string, target: string, overrides: Partial<EchoOptions> = {}) {
  return detectEcho(source, target, options(source, overrides))
}

describe('echo detection', () => {
  it('rejects an exact echo, ignoring case and whitespace', () => {
    expect(echo('Lieferung bearbeiten', 'Lieferung bearbeiten')).toEqual({ kind: 'exact' })
    expect(echo('Lieferung  bearbeiten', ' lieferung bearbeiten')).toEqual({ kind: 'exact' })
    expect(echo('Lieferung bearbeiten', 'Modificar el envío')).toBeUndefined()
  })

  it('never treats a source with fewer than four letters as an echo', () => {
    expect(isExactEcho('OK', 'OK')).toBe(false)
    expect(isExactEcho('kg/m', 'kg/m')).toBe(false)
    expect(echo('USB 3', 'USB 3')).toBeUndefined()
    expect(echo('Kran', 'Kran')).toEqual({ kind: 'exact' })
  })

  it('rejects a near echo at the threshold share of unchanged words', () => {
    const source = 'Die Lieferung des Krans wurde heute storniert.'
    const reworded = 'Die Lieferung des Kranes wurde heute storniert.'
    expect(unchangedWordShare(source, reworded)).toBe(0.8)
    expect(echo(source, reworded)).toEqual({ kind: 'near', share: 0.8 })
    expect(echo(source, reworded, { threshold: 0.9 })).toBeUndefined()
    expect(echo(source, 'La entrega de la grúa se canceló hoy.')).toBeUndefined()
  })

  it('checks near echoes only for sources with three or more long words', () => {
    expect(unchangedWordShare('Kran an Gabel', 'Grúa en Gabel')).toBeUndefined()
    expect(echo('Kran an Gabel hängen', 'Colgar Kran an Gabel')).toBeUndefined()
  })

  it('disables near echoes with a threshold of 1, keeps exact echoes', () => {
    const source = 'Die Lieferung des Krans wurde heute storniert.'
    expect(echo(source, 'Die Lieferung des Kranes wurde heute storniert.', { threshold: 1 })).toBeUndefined()
    expect(echo(source, source, { threshold: 1 })).toEqual({ kind: 'exact' })
  })

  it('allows raw source values from the allowlist', () => {
    expect(echo('Lexaflow Cloud', 'Lexaflow Cloud', { allowlist: ['Lexaflow Cloud'] })).toBeUndefined()
    expect(detectEcho('Datei', 'Datei', options('{count} Datei', { allowlist: ['{count} Datei'] }))).toBeUndefined()
  })

  it('ignores glossary terms whose target equals the source term', () => {
    const glossary = { Palettenwagen: 'Palettenwagen', Kran: 'grúa' }
    expect(echo('Palettenwagen', 'Palettenwagen', { glossary })).toBeUndefined()
    expect(echo('Palettenwagen Kran', 'Palettenwagen grúa', { glossary })).toBeUndefined()
    expect(echo('Palettenwagen warten', 'Palettenwagen warten', { glossary })).toEqual({ kind: 'exact' })
  })

  it('accepts a translation that keeps cognates when the rest differs', () => {
    expect(echo('Status Filter Export Name', 'Filtro de Status Export Name')).toBeUndefined()
    expect(echo('Status Filter Export Name', 'Status Filter Export Name')).toEqual({ kind: 'exact' })
  })

  it('accepts a translation that keeps a brand name', () => {
    expect(echo('Kran über Lexaflow Cloud bestellen', 'Pedir grúa a través de Lexaflow Cloud')).toBeUndefined()
    expect(echo('Mit Lexaflow anmelden', 'Entrar con Lexaflow')).toBeUndefined()
    expect(echo('Lexaflow', 'Lexaflow')).toEqual({ kind: 'exact' })
    expect(echo('Lexaflow', 'Lexaflow', { allowlist: ['Lexaflow'] })).toBeUndefined()
  })

  it('skips the check when source and target share the language', () => {
    expect(echo('Lieferung bearbeiten', 'Lieferung bearbeiten', { targetLocale: 'de-AT' })).toBeUndefined()
    expect(echo('Lieferung bearbeiten', 'Lieferung bearbeiten', { sourceLocale: 'de_CH', targetLocale: 'DE' })).toBeUndefined()
  })
})
