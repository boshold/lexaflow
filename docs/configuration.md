# Configuration

This page lists the top-level fields of `lexaflow.config.ts` with their defaults and links to the pages that explain them.

The config file is `lexaflow.config.*` in the working directory, or the file named by `--config` or `LEXAFLOW_CONFIG` (see [CLI basics](cli.md#cli-basics)). A `lexaflow.config.local.*` file next to it is merged over it for one developer (see [Choosing a provider](ai-providers.md#choosing-a-provider)). Wrap the config in `defineConfig` from `@bosdev/lexaflow-library`; nested fields with a default may be left out.

```ts
import { defineConfig } from '@bosdev/lexaflow-library'

export default defineConfig({
  sourceLocale: 'en',
  targetLocales: ['de', 'fr'],
  sourceFiles: ['locales/source/**/*.json'],
  outputFormat: 'nuxt-i18n',
  outputDir: 'locales',
  adapter: 'ai',
  ai: { provider: 'anthropic', apiKey: '$ANTHROPIC_API_KEY' },
})
```

Run `pnpm exec lexaflow validate` to check your config. Unknown options carry the rule `CONFIG_UNKNOWN_KEY`, the file and the full key path. For example, `outputDri` suggests `outputDir`. Use `validate --strict` in CI to fail on these warnings. The library supports the same check with `engine.validate({ strict: true })`.

## Files and locales

| Field | Default | Purpose |
| --- | --- | --- |
| `sourceLocale` | `'en'` | Locale of the source files |
| `targetLocales` | required | Locales to translate into. Repeated locales run once, in first-seen order |
| `handWrittenLocales` | `[]` | Target locales that people write. Each must also be in `targetLocales`. See [Hand-written locales](adopting.md#hand-written-locales) |
| `sourceFiles` | required | Globs of source files (`.json`, `.json5`, `.yaml`). Each file is one namespace, see [Namespaces and file layout](namespaces.md#namespaces-and-file-layout) |
| `source.path` | none | Names namespaces by folder, see [Namespaces and file layout](namespaces.md#namespaces-and-file-layout) |
| `outputFormat` | required | `vue-i18n`, `nuxt-i18n`, or `i18next`. The Nuxt module defaults it to `nuxt-i18n` |
| `outputDir` | `'locales'` | Directory of the generated runtime files |
| `lockFile` | `'.lexaflow-lock.json'` | Path of the [lock file](lock-file.md#lock-file) |
| `interpolation` | `{ prefix: '{{', suffix: '}}' }` | Placeholder delimiters in source values. With the default, write `Hello {{name}}` in the source; a `vue-i18n` or `nuxt-i18n` output gets `Hello {name}`. A `{name}` in the source is then plain text and is written as `{'{'}name{'}'}`. Set `{ prefix: '{', suffix: '}' }` to write `{name}` in the source. `lexaflow import` writes `{{name}}` |
| `contextSeparator` | `' > '` | Joins an inherited `$context` with a nested one |

## Output

| Field | Default | Purpose |
| --- | --- | --- |
| `output.namespaceMode` | `'merge'` | One file per locale, or one per locale and namespace. See [Namespaces and file layout](namespaces.md#namespaces-and-file-layout) |
| `output.path` | none | Output path pattern; overrides `namespaceMode` |
| `output.pipePlurals` | `'source'` | vue-i18n plural layout, see [vue-i18n pipe plurals](source-hints-and-plurals.md#vue-i18n-pipe-plurals) |
| `output.pluralDecimals` | `'last'` | See [Decimal plural forms](source-hints-and-plurals.md#decimal-plural-forms) |
| `output.pluralForms` | none | Plural categories per locale. List each category once |
| `output.countVariables` | `['count', 'n']` | See [Count messages](source-hints-and-plurals.md#count-messages) |
| `output.indent` | `2` | Spaces per indentation level, as a non-negative integer |
| `output.sortKeys` | `true` | Sort keys in the output files |
| `output.flatKeys` | `false` | Write flat dotted keys instead of nested objects |

## Translation

| Field | Default | Purpose |
| --- | --- | --- |
| `adapter` | `'ai'` when the config has an `ai` section and no `deepl` section, else `'deepl'` | `'ai'`, `'deepl'`, or an object that implements `TranslationAdapter` |
| `ai` | none | See [AI settings](ai-providers.md#ai-settings) and [Glossary, term notes and instructions](glossary-and-notes.md) |
| `deepl` | none | See [DeepL](deepl.md#deepl) |
| `translation.mode` | `'incremental'` | See [Translation selection and CI](cli.md#translation-selection-and-ci) |
| `translation.humanEdits` | `'preserve'` | See [Translation selection and CI](cli.md#translation-selection-and-ci) |
| `translation.concurrency` | `1` | Maximum concurrent requests, an integer from 1 to 10 |
| `translation.retries` | `3` | Number of retries for items that fail their checks. Set to zero to disable retries, see [Source hints](source-hints-and-plurals.md#source-hints) |
| `translation.failureMode` | `'continue'` | `'continue'` or `'abort'`, see [AI settings](ai-providers.md#ai-settings) |
| `translation.maxCost` | none | Budget in USD, see [Rate limits, stops, and budgets](ai-providers.md#rate-limits-stops-and-budgets) |
| `translation.fillPluralForms` | `true` for i18next, `false` for Vue/Nuxt | See [Plural generation](source-hints-and-plurals.md#plural-generation) |
| `watch.debounce` | `500` | Milliseconds to wait after a source change in `translate --watch` (at least 100) |

## Checks

| Field | Default | Purpose |
| --- | --- | --- |
| `qa` | see the page | Settings of the `qa` checks, see [Checking the output](qa-checks.md#checking-the-output) |
| `validation.htmlMessages` | `'reject'` for Nuxt, `'allow'` otherwise | See the end of [Decimal plural forms](source-hints-and-plurals.md#decimal-plural-forms) |
| `validation.linkFallbackLocales` | `{}` | Analysis hints for linked messages, same place |
| `validation.crossFileCollisions` | `true` | Warns about keys defined in more than one namespace of a shared output file |
| `validation.keyCollisions` | `true` | `validate` rule of the same name |
| `validation.dollarCheck` | `true` | `validate` rule of the same name |
| `validation.consistentInterpolation` | `true` | `validate` rule of the same name |
| `validation.requiredSuffixes` | `[]` | `validate` rule of the same name |
| `validation.orphanedKeys` | `'warn'` | `'warn'`, `'error'`, or `'ignore'`; `validate` rule of the same name |

## Source file keys

Keys that start with `$` inside a source message are reserved:

| Key | Purpose |
| --- | --- |
| `$value` | The message text when the message also has other `$` keys |
| `$context` | Context for the translator. A nested `$context` is joined to the inherited one with `contextSeparator` |
| `$contextOverride` | Replaces the inherited context instead of joining it |
| `$example` | An example sent with the item |
| `$note`, `$maxLength`, `$countMessage` | See [Source hints](source-hints-and-plurals.md#source-hints) |
| `$raw` | Skips translation; runtime syntax and layout checks still apply |
| `$zero`, `$one`, `$two`, `$few`, `$many`, `$other` | Plural forms, see [Plural generation](source-hints-and-plurals.md#plural-generation) |
| `$male`, `$female`, `$neutral` | Gender variants; they can contain plural forms |
