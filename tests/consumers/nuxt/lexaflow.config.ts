import { defineConfig } from '@bosdev/lexaflow-library'
import { fixtureAdapter } from './fixture-data.mjs'

export default defineConfig({
  sourceLocale: 'de',
  sourceFiles: ['i18n/source/*.de.json5'],
  source: { path: 'i18n/source/{namespace}.{locale}.json5' },
  targetLocales: ['en', 'pl', 'en-GB'],
  outputFormat: 'nuxt-i18n',
  outputDir: 'i18n/locales',
  output: { path: '{outputDir}/{locale}/{namespace}.json', flatKeys: true, pipePlurals: 'cldr', pluralDecimals: 'cldr', countVariables: ['count', 'amount'] },
  validation: { crossFileCollisions: false },
  adapter: fixtureAdapter,
})
