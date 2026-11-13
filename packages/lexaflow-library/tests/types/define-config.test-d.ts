import { defineConfig } from '../../src/api/define-config.js'

// output.path without output.namespaceMode (#46)
defineConfig({
  sourceLocale: 'de',
  targetLocales: ['en'],
  sourceFiles: ['src/{namespace}/de.json'],
  outputFormat: 'nuxt-i18n',
  output: { path: '{outputDir}/{namespace}/{locale}.json', flatKeys: true },
  interpolation: { prefix: '{' },
  translation: { retries: 1 },
})

// Partial configs stay valid
defineConfig({ output: { pipePlurals: 'cldr', pluralDecimals: 'cldr' } })

// @ts-expect-error unknown output format
defineConfig({ outputFormat: 'gettext' })

// @ts-expect-error unknown namespace mode
defineConfig({ output: { namespaceMode: 'flat' } })
