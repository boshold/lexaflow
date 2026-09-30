# lexaflow

lexaflow translates source locale files with DeepL, Google Gemini, or Mistral. It supports JSON, JSON5, and YAML sources and emits vue-i18n, i18next, or nuxt-i18n JSON.

## Install

Node.js 22.18 or newer is required.

The packages are published to the npm registry. Point the `@bosdev` scope at that registry in `.npmrc` and authenticate with a token that can read packages:

```ini
```

```sh
pnpm add -D @bosdev/lexaflow @bosdev/lexaflow-library
pnpm exec lexaflow init
```

`init` creates `lexaflow.config.ts` and `locales/source/common.json`. It does not create or change an environment file.

## CLI basics

```sh
pnpm exec lexaflow translate
pnpm exec lexaflow translate --dry
pnpm exec lexaflow translate --locales de,fr --keys 'checkout.*'
pnpm exec lexaflow translate --watch
pnpm exec lexaflow status
pnpm exec lexaflow validate
```

`translate` also accepts `--force`, `--prune`, `--provider <name>`, `--max-cost <usd>`, `--ci`, `--verbose`, `--quiet`, and `--config <path>`. `import` imports an existing vue-i18n, i18next, or nuxt-i18n file. Run `pnpm exec lexaflow --help` or `pnpm exec lexaflow <command> --help` for the full syntax.

## DeepL

Put the key in `.env`:

```dotenv
DEEPL_API_KEY=your-key
```

Configure the adapter:

```ts
import { defineConfig } from '@bosdev/lexaflow-library'

export default defineConfig({
  sourceLocale: 'en',
  targetLocales: ['de', 'fr'],
  sourceFiles: ['locales/source/**/*.json'],
  outputFormat: 'i18next',
  outputDir: 'locales',
  adapter: 'deepl',
  deepl: {
    apiKey: '$DEEPL_API_KEY',
  },
})
```

The DeepL adapter also supports `freeApi`, `modelType`, `formality`, `formalityPerLocale`, `splitSentences`, `glossaryIds`, `customInstructions`, `batchSize`, and `includeKeyContext`.

## AI quick start

For Google Gemini, put this in `.env`:

```dotenv
GOOGLE_AI_TOKEN=your-key
```

Then use this config:

```ts
import { defineConfig } from '@bosdev/lexaflow-library'

export default defineConfig({
  sourceLocale: 'en',
  targetLocales: ['de', 'fr'],
  sourceFiles: ['locales/source/**/*.json'],
  outputFormat: 'i18next',
  outputDir: 'locales',
  adapter: 'ai',
  ai: {
    provider: 'google',
    apiKey: '$GOOGLE_AI_TOKEN',
  },
})
```

Run `pnpm exec lexaflow translate --dry` to inspect the request, token, and list-price estimate without an API call or file write. Then run `pnpm exec lexaflow translate`.

For Mistral, set `MISTRAL_AI_TOKEN` in `.env` and change the adapter block:

```ts
ai: {
  provider: 'mistral',
  apiKey: '$MISTRAL_AI_TOKEN',
},
```

Environment references must match `$NAME`. An unset reference is a config error. Use `$$NAME` when the literal value must be `$NAME`.

### AI settings

| Field | Default | Purpose |
| --- | --- | --- |
| `provider` | required | `google` or `mistral` |
| `model` | provider default | Google: `gemini-3.6-flash`. Mistral: `mistral-small-latest` |
| `apiKey` | required | Key value or an environment reference |
| `tier` | `free` | `free` or `paid`; selects rate-limit defaults and billed-cost reporting |
| `reasoning` | `none` | Translation reasoning: `provider-default`, `none`, `minimal`, `low`, `medium`, or `high` |
| `review` | `true` | Runs a second pass that returns corrections only |
| `reviewModel` | translation model | Optional separate model for review |
| `reviewReasoning` | `low` | Review reasoning, with the same choices as `reasoning` |
| `temperature` | `0.2` | Generation temperature from 0 to 1 |
| `formality` | `prefer_more` | `default`, `more`, `less`, `prefer_more`, or `prefer_less` |
| `formalityPerLocale` | `{}` | Formality override by target locale |
| `glossary` | `{}` | Source-to-target term map by target locale |
| `customInstructions` | `[]` | Product or style instructions added to the prompt |
| `includeKeyContext` | `true` | Sends the translation key path as context |
| `batchSize` | `40` | Items per request, from 1 to 100 |
| `rateLimit` | provider and tier defaults | Optional `rpm`, `tpm`, and `rpd` limits |

Example with every setting:

```ts
ai: {
  provider: 'google',
  model: 'gemini-3.6-flash',
  apiKey: '$GOOGLE_AI_TOKEN',
  tier: 'free',
  reasoning: 'none',
  review: true,
  reviewModel: 'gemini-3.7-flash',
  reviewReasoning: 'low',
  temperature: 0.2,
  formality: 'prefer_more',
  formalityPerLocale: { de: 'more', en: 'default' },
  glossary: { de: { Dashboard: 'Ubersicht', Workspace: 'Arbeitsbereich' } },
  customInstructions: ['Do not translate the product name Lexaflow.'],
  includeKeyContext: true,
  batchSize: 40,
  rateLimit: { rpm: 5, tpm: 250000 },
},
translation: {
  concurrency: 1,
  retries: 3,
  failureMode: 'continue',
  maxCost: 2,
  fillPluralForms: true,
},
```

`gemini-3.6-flash` is the Google default. Use `gemini-3.7-flash` for a quality upgrade. `mistral-small-latest` is the Mistral default. Use `mistral-medium-latest` for a quality upgrade.

The translation pass requests no reasoning by default. A model can raise this to its supported minimum. The review pass uses low reasoning and the same model unless `reviewModel` is set. Disable the extra request with `review: false` if request count matters more than the review pass.

### Rate limits, stops, and budgets

The built-in limits are approximate. Current free-tier defaults are 5 RPM and 250,000 TPM for the default Google model, and 60 RPM and 500,000 TPM for Mistral. Paid defaults are 150 RPM and 1,000,000 TPM for Google, and 300 RPM and 2,000,000 TPM for Mistral. Provider 429 responses remain authoritative. Set `ai.rateLimit.rpm`, `tpm`, or `rpd` to use limits from your account.

When a daily quota, persistent rate limit, or budget stops a run, lexaflow writes completed translations and its lock file. It leaves unfinished items pending. Run the same command later to continue. A stopped run exits with code 4. In `--ci` mode it still exits with code 4.

Set `translation.maxCost` or pass `--max-cost <usd>` to cap a run. The CLI flag overrides the config value. The cap always uses provider list price, including on the free tier. If price data is missing, lexaflow stops instead of running without a cap. `--dry` compares its offline estimate with the same cap.

### Source hints

`$note` gives the model context. `$maxLength` is a positive integer limit for the final translated text.

```json
{
  "checkout": {
    "submit": {
      "$value": "Place order",
      "$note": "Primary button on the final checkout step",
      "$maxLength": 24
    }
  }
}
```

The AI adapter checks placeholders, linked messages, empty output, length limits, and required plural forms. It retries failed items separately.

### Plural generation

The AI adapter can create the plural forms required by each target locale. `translation.fillPluralForms` defaults to `true` for i18next and `false` for vue-i18n and nuxt-i18n. DeepL does not generate plural forms.

For vue-i18n or nuxt-i18n, enable it only when the app supplies matching `pluralRules`. lexaflow writes pipe forms in CLDR order: `zero`, `one`, `two`, `few`, `many`, `other`, with categories that do not apply to the locale omitted. Polish therefore uses `one | few | many | other`.

```ts
const polishOrder = ['one', 'few', 'many', 'other']

export default defineI18nConfig(() => ({
  pluralRules: {
    pl: (choice: number, choicesLength: number) => {
      const category = new Intl.PluralRules('pl').select(choice)
      const index = polishOrder.findIndex(form => form === category)
      return index < 0 ? choicesLength - 1 : Math.min(index, choicesLength - 1)
    },
  },
}))
```

## Nuxt module

Install the module and library:

```sh
pnpm add -D @bosdev/lexaflow-nuxt @bosdev/lexaflow-library
```

Configure it in `nuxt.config.ts`. Nuxt loads `.env`; lexaflow resolves the API key when it creates the engine.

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
      provider: 'google',
      apiKey: '$GOOGLE_AI_TOKEN',
    },
    watchOnDev: true,
  },
})
```

Development mode watches source files when `watchOnDev` is true. Production builds translate with CI checks. A quota or budget stop throws an error and fails the build, while completed translations remain saved.

## Privacy

lexaflow sends source strings and prompt context to the selected provider. API keys are not logged. Google may use content submitted through the Gemini free tier to improve its products. Use a paid tier key for confidential strings and set `tier: 'paid'` so rate limits and billed-cost reports match it.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Success |
| 1 | CI error result (reserved; translation failures use code 3) |
| 2 | Invalid config, unset environment reference, or invalid `--max-cost` |
| 3 | Translation or command failed |
| 4 | Run stopped by quota or budget, including an estimate over budget or missing price data with a cap |
