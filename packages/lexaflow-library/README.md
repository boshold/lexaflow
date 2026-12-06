<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/kboshold/lexaflow/main/lexaflow.svg">
    <img src="https://raw.githubusercontent.com/kboshold/lexaflow/main/lexaflow-light.svg" alt="LexaFlow" width="600">
  </picture>
</p>

# LexaFlow Library

Run LexaFlow from Node.js to validate catalogs, preview pending translations, and write locale files for Vue I18n, Nuxt I18n, or i18next. The library uses the same config and lock file as the [LexaFlow CLI](https://www.npmjs.com/package/@bosdev/lexaflow).

[Install](#install) · [Quick start](#quick-start) · [Write translations](#write-translations) · [Library guide](https://github.com/kboshold/lexaflow/blob/main/docs/library.md)

## Install

```sh
pnpm add @bosdev/lexaflow-library
```

Install the library when your project imports the engine or uses `defineConfig`. For terminal commands, install the [CLI](https://www.npmjs.com/package/@bosdev/lexaflow).

## Quick start

Create `locales/source/common.json` with two messages. The app supplies `{{name}}` at runtime.

```json
{
  "greeting": "Hello {{name}}",
  "save": "Save changes"
}
```

Create `lexaflow.config.ts` in your project root. `defineConfig` gives your editor types for the config.

```ts
import { defineConfig } from '@bosdev/lexaflow-library'

export default defineConfig({
  sourceLocale: 'en',
  targetLocales: ['de', 'fr'],
  sourceFiles: ['locales/source/**/*.json'],
  outputFormat: 'vue-i18n',
  outputDir: 'locales',
  adapter: 'ai',
  ai: {
    provider: 'anthropic',
    apiKey: '$ANTHROPIC_API_KEY',
  },
})
```

Save this as `check-translations.mjs`. It validates the catalog and lists pending messages without a provider call.

```js
import { createEngine, loadLexaflowConfig } from '@bosdev/lexaflow-library'

const config = await loadLexaflowConfig({
  cwd: process.cwd(),
  requireAiProvider: false,
})
const engine = createEngine(config)

const validation = await engine.validate()
if (!validation.isValid) {
  console.error(validation.errors)
  process.exit(1)
}

const plan = await engine.translate({ check: true })
console.log(`${plan.pending} pending translations`)
console.table(plan.pendingGroups ?? [])
```

Run it from the project root. With an empty target catalog, the script reports four pending translations, two in each target language.

```sh
node check-translations.mjs
```

## Write translations

Set `ANTHROPIC_API_KEY` in your shell or project `.env`. Keep `.env` out of Git. In a script that should write translations, use the same config and engine, then run:

```js
const result = await engine.translate()
console.log({ translated: result.translated, pending: result.pending })
if (result.pending > 0 || result.failed > 0) {
  process.exitCode = 1
}
```

The example writes `locales/de.json` and `locales/fr.json` alongside the source-language output. Commit the generated catalogs and `.lexaflow-lock.json` with your source. Change one source message and the next check reports that message for each target language. Adopt existing catalogs to preserve hand-edited wording. [Adopt existing translations](https://github.com/kboshold/lexaflow/blob/main/docs/adopting.md)

## Engine methods

| Method | Use it to |
| --- | --- |
| `validate()` | Check config, source messages, and existing output. |
| `status()` | Count missing, outdated, and protected messages per locale. |
| `translate({ check: true })` | Report pending work without writing files. |
| `qa()` | Check generated messages against the source. |
| `watch()` | Translate on source edits. Call `session.stop()` when shutting down. |

The package includes ESM, CommonJS, and TypeScript declarations. Import `@bosdev/lexaflow-library/plural-rules` for Vue plural helpers. [Library API](https://github.com/kboshold/lexaflow/blob/main/docs/library.md) · [Configuration](https://github.com/kboshold/lexaflow/blob/main/docs/configuration.md) · [Provider setup](https://github.com/kboshold/lexaflow/blob/main/docs/ai-providers.md)

## License

MIT. [License](https://github.com/kboshold/lexaflow/blob/main/LICENSE)
