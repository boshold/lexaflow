import { describe, it, expect } from 'vitest'
import { toDeepLSource, toDeepLTarget } from '../../../../src/adapters/deepl/locale.js'
import { ConfigError } from '../../../../src/core/errors.js'

describe('toDeepLSource', () => {
  it('uses the language subtag', () => {
    expect(toDeepLSource('en')).toBe('en')
    expect(toDeepLSource('en-US')).toBe('en')
    expect(toDeepLSource('de')).toBe('de')
    expect(toDeepLSource('pt-br')).toBe('pt')
    expect(toDeepLSource('zh_Hant_TW')).toBe('zh')
  })

  it('rejects unsupported source locales', () => {
    expect(() => toDeepLSource('xx')).toThrow(ConfigError)
  })
})

describe('toDeepLTarget', () => {
  it.each([
    ['pt-br', 'pt-BR'], ['pt-BR', 'pt-BR'], ['pt', 'pt-PT'], ['pt-PT', 'pt-PT'], ['pt-AO', 'pt-PT'], ['pt-MZ', 'pt-PT'],
    ['en', 'en-US'], ['en-US', 'en-US'], ['en-gb', 'en-GB'], ['en-GB', 'en-GB'], ['en-AU', 'en-GB'], ['en-CA', 'en-GB'], ['en-PH', 'en-US'],
    ['zh', 'zh-HANS'], ['zh-CN', 'zh-HANS'], ['zh-Hans-HK', 'zh-HANS'], ['zh-hant', 'zh-HANT'], ['zh-TW', 'zh-HANT'], ['zh-HK', 'zh-HANT'], ['zh-MO', 'zh-HANT'], ['zh-Hant-TW', 'zh-HANT'],
    ['es', 'es'], ['es-ES', 'es'], ['es-MX', 'es-419'], ['es-419', 'es-419'],
    ['fr', 'fr'], ['fr-FR', 'fr'], ['fr-CA', 'fr-CA'],
    ['de', 'de'], ['de-DE', 'de'], ['de-AT', 'de'], ['de-CH', 'de-CH'],
    ['no', 'nb'], ['nb-NO', 'nb'],
  ])('maps %s to %s', (locale, code) => {
    expect(toDeepLTarget(locale)).toBe(code)
  })

  it('strips the region of other locales', () => {
    expect(toDeepLTarget('ja')).toBe('ja')
    expect(toDeepLTarget('bg-BG')).toBe('bg')
    expect(toDeepLTarget('cs-CZ')).toBe('cs')
    expect(toDeepLTarget('da-DK')).toBe('da')
  })

  it('rejects unsupported target locales', () => {
    expect(() => toDeepLTarget('xx-YY')).toThrow('DeepL does not support target locale "xx-YY"')
    expect(() => toDeepLTarget('xx-YY')).toThrow(ConfigError)
  })
})
