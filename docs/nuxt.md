# Nuxt module

This page covers the Nuxt module `@bosdev/lexaflow-nuxt`.

Install the module and library:

```sh
pnpm add -D @bosdev/lexaflow-nuxt @bosdev/lexaflow-library
```

If a Nuxt 4.7.1 install reports vulnerable Nitro dependencies, see the [tested pnpm overrides](../packages/lexaflow-nuxt/README.md#nuxt-dependency-audit).

Configure it in `nuxt.config.ts`. Nuxt loads `.env`; provider credentials resolve only when eligible live work needs the adapter.

```ts
export default defineNuxtConfig({
  modules: ['@bosdev/lexaflow-nuxt'],
  lexaflow: {
    sourceLocale: 'en',
    targetLocales: ['de', 'fr'],
    sourceFiles: ['locales/source/**/*.json'],
    outputFormat: 'nuxt-i18n',
    outputDir: 'locales',
    adapter: 'ai',
    ai: {
      provider: 'anthropic',
      apiKey: '$ANTHROPIC_API_KEY',
    },
    watchOnDev: false,
    translateOnBuild: false,
  },
})
```

Both options default to false. Normal development starts no translation watcher. Production builds validate config, source and present-output structure offline; missing, stale or protected messages alone do not fail the build. Run a separate scoped `lexaflow translate --check` when CI must enforce completeness or freshness.

The module loads `lexaflow.config.*` and `lexaflow.config.local.*` from the Nuxt root (or the file in the `configFile` option) with the same loader as the CLI; options in `nuxt.config.ts` go on top, and `outputFormat` defaults to `nuxt-i18n`. It needs Nuxt 4.

Set `watchOnDev: true` to watch source edits during development, or `translateOnBuild: true` to translate before production builds. Successful translation permits the build; unresolved selected messages, provider failures, cancellation, deadlines and quota, budget, batch or fatal stops fail it. A stop fails with `QUOTA_STOPPED`, `BUDGET_STOPPED` or `BATCH_STOPPED` (exit code 4), or `FATAL_STOPPED` (exit code 1). Completed translations remain saved. Watch startup waits for readiness, and `nuxt.close()` awaits cleanup of queued and active work. Background failures produce one safe diagnostic per session.

Relative source, output and lock paths resolve from the Nuxt project root, even when the caller runs elsewhere.
