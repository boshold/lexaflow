import { describe, it, expect } from 'vitest'
import { toDeepLSource, toDeepLTarget } from '../../../../src/adapters/deepl/locale.js'

describe('toDeepLSource', () => {
  it('extracts base code and uppercases', () => {
    expect(toDeepLSource('en')).toBe('EN')
    expect(toDeepLSource('en-US')).toBe('EN')
    expect(toDeepLSource('de')).toBe('DE')
    expect(toDeepLSource('pt-br')).toBe('PT')
  })
})

describe('toDeepLTarget', () => {
  it('maps pt-br to PT-BR', () => {
    expect(toDeepLTarget('pt-br')).toBe('PT-BR')
    expect(toDeepLTarget('pt-BR')).toBe('PT-BR')
  })

  it('maps pt to PT-PT', () => {
    expect(toDeepLTarget('pt')).toBe('PT-PT')
  })

  it('maps en to EN-US', () => {
    expect(toDeepLTarget('en')).toBe('EN-US')
  })

  it('maps en-gb to EN-GB', () => {
    expect(toDeepLTarget('en-gb')).toBe('EN-GB')
    expect(toDeepLTarget('en-GB')).toBe('EN-GB')
  })

  it('maps zh to ZH-HANS', () => {
    expect(toDeepLTarget('zh')).toBe('ZH-HANS')
  })

  it('maps zh-hant to ZH-HANT', () => {
    expect(toDeepLTarget('zh-hant')).toBe('ZH-HANT')
  })

  it('uppercases unmapped locales', () => {
    expect(toDeepLTarget('de')).toBe('DE')
    expect(toDeepLTarget('fr')).toBe('FR')
    expect(toDeepLTarget('ja')).toBe('JA')
  })

  it('strips region for unmapped BCP47 locales', () => {
    expect(toDeepLTarget('de-DE')).toBe('DE')
    expect(toDeepLTarget('fr-FR')).toBe('FR')
    expect(toDeepLTarget('bg-BG')).toBe('BG')
    expect(toDeepLTarget('cs-CZ')).toBe('CS')
    expect(toDeepLTarget('da-DK')).toBe('DA')
    expect(toDeepLTarget('es-ES')).toBe('ES')
  })
})
