import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createI18n } from 'vue-i18n'
import { z } from 'zod'
import { runPipeline } from '../../src/core/engine.js'
import { pluralRulesFor } from '../../src/core/plurals.js'
import type { TranslationAdapter } from '../../src/types/adapter.js'
import type { LexaflowConfig } from '../../src/types/config.js'
import { testConfig, translationConfig, validationConfig } from '../support/config.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** Keeps the source text; pipe plurals get one form per requested category */
const adapter: TranslationAdapter = {
  name: 'mock',
  async translateBatch(request) {
    return {
      translations: request.texts.map((text) => {
        const categories = text.pipePluralCategories
        const translatedValue = categories
          ? categories.map(category => `${category}: <x id="1">count</x> files`).join(' | ')
          : text.value
        return { id: text.id, translatedValue }
      }),
    }
  },
  async checkStatus() {
    return { available: true }
  },
  validateConfig() {},
}

describe('vue-i18n round trip', () => {
  it('emits messages that the vue-i18n compiler renders as written in the source', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lexaflow-vue-i18n-'))
    dirs.push(dir)
    writeFileSync(join(dir, 'common.json'), JSON.stringify({
      braces: 'Use {braces} and } here',
      mail: 'Write to info@example.com',
      pipe: "Yes {'|'} No",
      price: 'Costs $5, not ${amount}',
      product: 'Product',
      linked: 'Open @:product',
      greeting: 'Hello {{name}}',
      files: 'one file | {{count}} files',
    }))
    const config = testConfig({
      sourceLocale: 'en',
      targetLocales: ['pl'],
      sourceFiles: ['common.json'],
      outputFormat: 'vue-i18n',
      outputDir: join(dir, 'output'),
      lockFile: join(dir, 'lock.json'),
      interpolation: { prefix: '{{', suffix: '}}' },
      contextSeparator: ' > ',
      output: { namespaceMode: 'merge', indent: 2, sortKeys: true, flatKeys: false, pipePlurals: 'cldr' },
      watch: { debounce: 500 },
      translation: translationConfig({ concurrency: 1, retries: 0, failureMode: 'continue' }),
      validation: validationConfig({ keyCollisions: true, crossFileCollisions: true, requiredSuffixes: [], orphanedKeys: 'ignore', dollarCheck: false, consistentInterpolation: true }),
      adapter: 'mock',
    })
    const result = await runPipeline({ config, adapter, sources: [{ file: 'common.json', namespace: 'common' }], cwd: dir })
    expect(result.failed).toBe(0)

    const messages = z.record(z.string(), z.string()).parse(JSON.parse(readFileSync(join(dir, 'output', 'pl.json'), 'utf8')))
    const i18n = createI18n({
      legacy: false,
      locale: 'pl',
      messages: { pl: messages },
      pluralRules: pluralRulesFor(['pl']),
      missingWarn: false,
      fallbackWarn: false,
    })
    const { t } = i18n.global

    expect(t('braces')).toBe('Use {braces} and } here')
    expect(t('mail')).toBe('Write to info@example.com')
    expect(t('pipe')).toBe('Yes | No')
    expect(t('price')).toBe('Costs $5, not ${amount}')
    expect(t('linked')).toBe('Open Product')
    expect(t('greeting', { name: 'Ada' })).toBe('Hello Ada')
    expect(messages.files!.split('|')).toHaveLength(3)
    expect(t('files', { count: 1 }, 1)).toBe('one: 1 files')
    expect(t('files', { count: 2 }, 2)).toBe('few: 2 files')
    expect(t('files', { count: 5 }, 5)).toBe('many: 5 files')
  })

  it('keeps vue-i18n syntax of a {}-style source byte for byte in the source output and an identity translation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lexaflow-vue-i18n-'))
    dirs.push(dir)
    const values = {
      product: 'Product',
      linked: 'Open @:product',
      lower: 'Open @.lower:product',
      quotedKey: "Open @:{'product'}",
      mail: "Write to info{'@'}example.com",
      braces: "Use {'{'}braces{'}'} as written",
      greeting: 'Hello {name}, you have {count} new messages',
      files: 'no files | one file | {count} files',
      mixed: "{name} {'|'} @:product {'@'} {'{'}x{'}'} | {count} times @.upper:product",
    }
    writeFileSync(join(dir, 'common.json'), JSON.stringify(values))
    const identity: TranslationAdapter = {
      ...adapter,
      async translateBatch(request) {
        return { translations: request.texts.map(text => ({ id: text.id, translatedValue: text.value })) }
      },
    }
    const config = testConfig({
      sourceLocale: 'en',
      targetLocales: ['de'],
      sourceFiles: ['common.json'],
      outputFormat: 'vue-i18n',
      outputDir: join(dir, 'output'),
      lockFile: join(dir, 'lock.json'),
      interpolation: { prefix: '{', suffix: '}' },
      contextSeparator: ' > ',
      output: { namespaceMode: 'merge', indent: 2, sortKeys: true, flatKeys: false },
      watch: { debounce: 500 },
      translation: translationConfig({ concurrency: 1, retries: 0, failureMode: 'continue' }),
      validation: validationConfig({ keyCollisions: true, crossFileCollisions: true, requiredSuffixes: [], orphanedKeys: 'ignore', dollarCheck: false, consistentInterpolation: true }),
      adapter: 'mock',
    })
    const result = await runPipeline({ config, adapter: identity, sources: [{ file: 'common.json', namespace: 'common' }], cwd: dir })
    expect(result.failed).toBe(0)

    const read = (locale: string): string => readFileSync(join(dir, 'output', `${locale}.json`), 'utf8')
    const parse = (text: string): Record<string, string> => z.record(z.string(), z.string()).parse(JSON.parse(text))
    expect(parse(read('en'))).toEqual(values)
    expect(read('de')).toBe(read('en'))

    const { t } = createI18n({ legacy: false, locale: 'de', messages: { de: parse(read('de')) }, missingWarn: false, fallbackWarn: false }).global
    expect(t('linked')).toBe('Open Product')
    expect(t('lower')).toBe('Open product')
    expect(t('quotedKey')).toBe('Open Product')
    expect(t('mail')).toBe('Write to info@example.com')
    expect(t('braces')).toBe('Use {braces} as written')
    expect(t('greeting', { name: 'Ada', count: 3 })).toBe('Hello Ada, you have 3 new messages')
    expect(t('files', { count: 2 }, 2)).toBe('2 files')
    expect(t('mixed', { name: 'Ada' }, 1)).toBe('Ada | Product @ {x}')
    expect(t('mixed', { count: 4 }, 4)).toBe('4 times PRODUCT')
  })
})
