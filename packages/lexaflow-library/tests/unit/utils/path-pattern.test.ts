import { describe, it, expect } from 'vitest'
import { matchNamespace, OUTPUT_PATH_PRESETS, renderPathPattern } from '../../../src/utils/path-pattern.js'
import { ConfigError } from '../../../src/core/errors.js'
import { resolveEmitter } from '../../../src/emitters/registry.js'
import { LexaflowConfigSchema } from '../../../src/config/schema.js'

describe('renderPathPattern', () => {
  it('fills outputDir, namespace and locale', () => {
    expect(renderPathPattern('{outputDir}/{namespace}/{locale}.json', { outputDir: 'i18n/locales', namespace: 'shop', locale: 'en' }))
      .toBe('i18n/locales/shop/en.json')
  })

  it('collapses the segment of an empty namespace without a double slash', () => {
    expect(renderPathPattern('{outputDir}/{namespace}/{locale}.json', { outputDir: 'i18n/locales', namespace: '', locale: 'en' }))
      .toBe('i18n/locales/en.json')
  })

  it('keeps absolute output dirs and trailing slashes clean', () => {
    expect(renderPathPattern('{outputDir}/{namespace}/{locale}.json', { outputDir: '/tmp/out/', namespace: 'admin', locale: 'de' }))
      .toBe('/tmp/out/admin/de.json')
  })

  it('renders the two namespaceMode presets as before', () => {
    expect(renderPathPattern(OUTPUT_PATH_PRESETS.merge, { outputDir: 'locales', namespace: 'common', locale: 'fr' })).toBe('locales/fr.json')
    expect(renderPathPattern(OUTPUT_PATH_PRESETS.separate, { outputDir: 'locales', namespace: 'common', locale: 'fr' })).toBe('locales/fr/common.json')
  })

  it('rejects an empty namespace inside a segment with other text', () => {
    expect(() => renderPathPattern(OUTPUT_PATH_PRESETS.separate, { outputDir: 'locales', namespace: '', locale: 'fr' }))
      .toThrow(ConfigError)
  })

  it('rejects unknown placeholders', () => {
    expect(() => renderPathPattern('{outputDir}/{lang}.json', { outputDir: 'x' })).toThrow('Unknown placeholder {lang}')
  })
})

describe('matchNamespace', () => {
  const pattern = 'i18n/source/{namespace}/{locale}.json5'

  it('returns the folder as namespace', () => {
    expect(matchNamespace(pattern, { locale: 'de' }, 'i18n/source/admin/de.json5')).toBe('admin')
  })

  it('returns the root namespace for a file directly in the folder', () => {
    expect(matchNamespace(pattern, { locale: 'de' }, 'i18n/source/de.json5')).toBe('')
  })

  it('returns undefined for other locales, deeper folders and other files', () => {
    expect(matchNamespace(pattern, { locale: 'de' }, 'i18n/source/en.json5')).toBeUndefined()
    expect(matchNamespace(pattern, { locale: 'de' }, 'i18n/source/a/b/de.json5')).toBeUndefined()
    expect(matchNamespace(pattern, { locale: 'de' }, 'other/de.json5')).toBeUndefined()
  })

  it('reads the namespace from a file name', () => {
    expect(matchNamespace('src/{locale}/{namespace}.json', { locale: 'en' }, 'src/en/common.json')).toBe('common')
    expect(matchNamespace('src/{namespace}.{locale}.json', { locale: 'en' }, 'src/admin.en.json')).toBe('admin')
  })
})

describe('emitters with output.path', () => {
  it.each(['vue-i18n', 'i18next', 'nuxt-i18n'] as const)('%s renders output.path and falls back to the namespaceMode preset', (format) => {
    const withPath = resolveEmitter(format, { namespaceMode: 'separate', path: '{outputDir}/{namespace}/{locale}.json' })
    expect(withPath.getOutputPath('out', 'en', '')).toBe('out/en.json')
    expect(withPath.getOutputPath('out', 'en', 'shop')).toBe('out/shop/en.json')
    expect(resolveEmitter(format, { namespaceMode: 'merge' }).getOutputPath('out', 'en', 'shop')).toBe('out/en.json')
    expect(resolveEmitter(format, { namespaceMode: 'separate' }).getOutputPath('out', 'en', 'shop')).toBe('out/en/shop.json')
  })
})

describe('config schema', () => {
  const base = { targetLocales: ['en'], sourceFiles: ['src/*.json'], outputFormat: 'vue-i18n', deepl: { apiKey: 'x' } }

  it('accepts output.path and source.path', () => {
    const config = LexaflowConfigSchema.parse({
      ...base,
      source: { path: 'src/{namespace}/{locale}.json5' },
      output: { path: '{outputDir}/{namespace}/{locale}.json' },
    })
    expect(config.output.path).toBe('{outputDir}/{namespace}/{locale}.json')
    expect(config.source?.path).toBe('src/{namespace}/{locale}.json5')
  })

  it('rejects unknown placeholders and an output.path without {locale}', () => {
    expect(LexaflowConfigSchema.safeParse({ ...base, output: { path: '{outputDir}/{lang}.json' } }).success).toBe(false)
    expect(LexaflowConfigSchema.safeParse({ ...base, output: { path: '{outputDir}/{namespace}.json' } }).success).toBe(false)
    expect(LexaflowConfigSchema.safeParse({ ...base, source: { path: '{outputDir}/{namespace}.json' } }).success).toBe(false)
  })
})
