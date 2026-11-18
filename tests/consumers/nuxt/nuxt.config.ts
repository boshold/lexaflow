import lexaflow from './lexaflow.config'

export default defineNuxtConfig({
  rootDir: import.meta.dirname,
  workspaceDir: import.meta.dirname,
  compatibilityDate: '2026-11-17',
  devtools: { enabled: false },
  telemetry: false,
  postcss: { plugins: { cssnano: { preset: 'default' } } },
  modules: ['@bosdev/lexaflow-nuxt', '@nuxtjs/i18n'],
  lexaflow,
  i18n: {
    strategy: 'no_prefix',
    defaultLocale: 'de',
    detectBrowserLanguage: false,
    langDir: 'locales',
    locales: [
      { code: 'de', language: 'de-DE', files: ['de/common.json', 'de/workshop.json', 'de/account.json'] },
      { code: 'en', language: 'en-US', files: ['en/common.json', 'en/workshop.json'] },
      { code: 'pl', language: 'pl-PL', files: ['pl/common.json', 'pl/workshop.json', 'pl/account.json'] },
      { code: 'en-GB', language: 'en-GB', files: ['en-GB/common.json'] },
    ],
    vueI18n: './i18n.config.ts',
    compilation: { strictMessage: true, escapeHtml: false },
  },
  nitro: { preset: 'node-server' },
})
