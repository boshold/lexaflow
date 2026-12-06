<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/kboshold/lexaflow/main/lexaflow.svg">
    <img src="https://raw.githubusercontent.com/kboshold/lexaflow/main/lexaflow-light.svg" alt="LexaFlow" width="600">
  </picture>
</h1>

<p align="center">Translate the messages that changed. Keep the wording your team edited by hand.</p>

<p align="center">
  <a href="#install">Get&nbsp;started</a> ·
  <a href="https://github.com/kboshold/lexaflow/blob/main/docs/adopting.md">Existing&nbsp;translations</a> ·
  <a href="https://github.com/kboshold/lexaflow/blob/main/docs/cli.md">CLI&nbsp;reference</a> ·
  <a href="https://github.com/kboshold/lexaflow/blob/main/docs/configuration.md">Configuration</a>
</p>

Write your messages in JSON, JSON5, or YAML. LexaFlow generates the locale files your Vue i18n, Nuxt i18n, or i18next app reads. You can preview changes and cost before making a provider call.

## Install

```sh
pnpm add -D @bosdev/lexaflow
```

The CLI installs the translation engine as a dependency. Install [the library](https://www.npmjs.com/package/@bosdev/lexaflow-library) directly if your code imports it.

## Quick start

Preview the starter catalog from your project root. These commands need no API key.

```sh
pnpm exec lexaflow init
pnpm exec lexaflow validate
pnpm exec lexaflow translate --dry
```

In a fresh project, `validate` reports zero errors and the preview lists four pending translations: two sample messages each for German and French.

### Translate your first messages

This example uses Anthropic and writes files that Nuxt i18n can load. The CLI steps also work in a standalone project.

1. Replace `locales/source/common.json` with these messages. Use plain strings for ordinary values and `{{name}}` for a value your app supplies at runtime.

   ```json
   {
     "nav": {
       "home": "Home",
       "settings": "Settings"
     },
     "greeting": "Hello {{name}}",
     "save": "Save changes"
   }
   ```

2. Open `lexaflow.config.ts`. The starter uses DeepL. For this example, replace its contents with the Anthropic config below.

   ```ts
   export default {
     sourceLocale: 'en',
     targetLocales: ['de', 'fr'],
     sourceFiles: ['locales/source/**/*.json'],
     outputFormat: 'nuxt-i18n',
     outputDir: 'i18n/locales',
     adapter: 'ai',
     ai: {
       provider: 'anthropic',
       apiKey: '$ANTHROPIC_API_KEY',
     },
   }
   ```

   `$ANTHROPIC_API_KEY` refers to an environment variable. LexaFlow also reads a `.env` file in the working directory. Keep that file out of Git.

3. Validate the config and preview the updated catalog.

   ```sh
   pnpm exec lexaflow validate
   pnpm exec lexaflow translate --dry
   ```

   Expect eight pending translations (four keys in each target locale) and an estimate in USD.

4. When the estimate looks right, set `ANTHROPIC_API_KEY` in your shell. Run the translation with a $1 estimated budget, then check the output.

   ```sh
   pnpm exec lexaflow translate --max-cost 1
   pnpm exec lexaflow qa
   ```

LexaFlow writes `i18n/locales/de.json`, `i18n/locales/fr.json`, the source locale file `i18n/locales/en.json`, and the lock file `.lexaflow-lock.json`. `i18n/locales/de.json` then looks like this (the wording comes from the model):

```json
{
  "greeting": "Hallo {name}",
  "nav": {
    "home": "Startseite",
    "settings": "Einstellungen"
  },
  "save": "Änderungen speichern"
}
```

Commit the config, source catalogs, generated catalogs, lock file, and Git attributes. To try an incremental update, change only `save` in the source and run `pnpm exec lexaflow translate --dry` again. You should see two pending translations, one per target locale.

Use `$value` when a message object also has metadata or variants. For example, `"open": { "$value": "Open", "$note": "Button that opens a saved project" }` gives the translator context. [Source hints](https://github.com/kboshold/lexaflow/blob/main/docs/source-hints-and-plurals.md#source-hints)

## Use the files in Nuxt

Use a Node version supported by your Nuxt release. In a Nuxt 4 app with `@nuxtjs/i18n` installed, open `nuxt.config.ts` and register the generated files with Nuxt i18n. Merge these options with your existing modules and locales.

```ts
export default defineNuxtConfig({
  modules: ['@nuxtjs/i18n'],
  i18n: {
    defaultLocale: 'en',
    langDir: 'locales',
    locales: [
      { code: 'en', file: 'en.json' },
      { code: 'de', file: 'de.json' },
      { code: 'fr', file: 'fr.json' },
    ],
  },
})
```

Use the greeting in a page template. With German selected and the sample output above, the page renders `Hallo Ada`.

```vue
<p>{{ $t('greeting', { name: 'Ada' }) }}</p>
```

For languages such as Polish, set `output.pipePlurals` to `cldr` and install matching plural rules so counts like 2, 5, and 22 render correctly. [Vue plural configuration](https://github.com/kboshold/lexaflow/blob/main/docs/source-hints-and-plurals.md#vue-i18n-pipe-plurals)

## Set up with an AI agent

Paste this prompt into your coding agent. The [setup instructions](https://github.com/kboshold/lexaflow/blob/main/packages/lexaflow/AGENTS.md) also ship in the CLI package.

```text
Follow https://github.com/kboshold/lexaflow/blob/main/packages/lexaflow/AGENTS.md to set up lexaflow in this project. Preserve existing translations and show me the estimate before calling a provider.
```

## Providers

| Provider | Adapter | Credential | Docs |
| --- | --- | --- | --- |
| `anthropic` | `ai` | `ANTHROPIC_API_KEY` | [AI providers](https://github.com/kboshold/lexaflow/blob/main/docs/ai-providers.md#ai-quick-start) |
| `openai` | `ai` | `OPENAI_API_KEY` | [AI providers](https://github.com/kboshold/lexaflow/blob/main/docs/ai-providers.md#ai-quick-start) |
| `google` | `ai` | `GOOGLE_AI_TOKEN` | [AI providers](https://github.com/kboshold/lexaflow/blob/main/docs/ai-providers.md#ai-quick-start) |
| `mistral` | `ai` | `MISTRAL_AI_TOKEN` | [AI providers](https://github.com/kboshold/lexaflow/blob/main/docs/ai-providers.md#ai-quick-start) |
| `claude-code` (experimental) | `ai` | Claude Code login | [Subscription providers](https://github.com/kboshold/lexaflow/blob/main/docs/ai-providers.md#subscription-providers-experimental) |
| `codex` (experimental) | `ai` | Codex login | [Subscription providers](https://github.com/kboshold/lexaflow/blob/main/docs/ai-providers.md#subscription-providers-experimental) |
| DeepL | `deepl` | `DEEPL_API_KEY` | [DeepL](https://github.com/kboshold/lexaflow/blob/main/docs/deepl.md) |

## Commands

| Command | What it does | Docs |
| --- | --- | --- |
| `init` | Creates a config and an example source file | [Quick start](#quick-start) |
| `translate` | Translates missing and changed messages; `--dry` estimates, `--check` only reports | [CLI reference](https://github.com/kboshold/lexaflow/blob/main/docs/cli.md) |
| `status` | Lists present, missing and outdated messages per locale | [CLI reference](https://github.com/kboshold/lexaflow/blob/main/docs/cli.md#cli-basics) |
| `validate` | Checks config, source and output structure | [CLI reference](https://github.com/kboshold/lexaflow/blob/main/docs/cli.md#exit-codes) |
| `qa` | Checks the output against the source offline | [Checking the output](https://github.com/kboshold/lexaflow/blob/main/docs/qa-checks.md) |
| `review` | Sends values with `qa` findings to the review model and writes verified corrections | [Repairing flagged values](https://github.com/kboshold/lexaflow/blob/main/docs/review.md) |
| `adopt` | Accepts existing translations in the lock file | [Existing and hand-written translations](https://github.com/kboshold/lexaflow/blob/main/docs/adopting.md) |
| `import` | Converts an existing runtime file into a source file | [CLI reference](https://github.com/kboshold/lexaflow/blob/main/docs/cli.md#cli-basics) |
| `glossary suggest` | Drafts glossary entries for review | [Drafting a glossary](https://github.com/kboshold/lexaflow/blob/main/docs/glossary-and-notes.md#drafting-a-glossary) |
| `provider` | Chooses the AI provider or lists detected ones | [Choosing a provider](https://github.com/kboshold/lexaflow/blob/main/docs/ai-providers.md#choosing-a-provider) |
| `lock setup-git`, `lock merge` | Registers the lock merge driver; merges lock files | [Lock file](https://github.com/kboshold/lexaflow/blob/main/docs/lock-file.md), [Namespaces](https://github.com/kboshold/lexaflow/blob/main/docs/namespaces.md#moving-from-one-config-per-namespace) |
| `recover` | Finishes or rolls back an interrupted write | [CLI reference](https://github.com/kboshold/lexaflow/blob/main/docs/cli.md#exit-codes) |

Run `pnpm exec lexaflow <command> --help` for all options.

## Guides

| If you want to… | Start here |
| --- | --- |
| Keep translations you already have | [Adopt existing catalogs](https://github.com/kboshold/lexaflow/blob/main/docs/adopting.md) |
| Run translations or check for pending work in CI | [CI recipes and exit codes](https://github.com/kboshold/lexaflow/blob/main/docs/ci-translation.md) |
| Control tone, terminology, plurals, or layout | [Glossary and notes](https://github.com/kboshold/lexaflow/blob/main/docs/glossary-and-notes.md) · [Plurals](https://github.com/kboshold/lexaflow/blob/main/docs/source-hints-and-plurals.md) · [Namespaces](https://github.com/kboshold/lexaflow/blob/main/docs/namespaces.md) |
| Call LexaFlow from your app or a build | [Library API](https://github.com/kboshold/lexaflow/blob/main/docs/library.md) · [Nuxt module](https://github.com/kboshold/lexaflow/blob/main/docs/nuxt.md) |
| Upgrade or contribute | [Upgrade from 0.9](https://github.com/kboshold/lexaflow/blob/main/docs/migration-0.10.md) · [Changelog](https://github.com/kboshold/lexaflow/blob/main/CHANGELOG.md) · [Development](https://github.com/kboshold/lexaflow/blob/main/docs/development.md) |

[Browse all documentation](https://github.com/kboshold/lexaflow/blob/main/docs/README.md)

## Troubleshooting your first run

| What you see | What to check |
| --- | --- |
| Translation reports that a credential is missing | Set the variable named in the error in your shell or project `.env`. For the Anthropic example above, use `ANTHROPIC_API_KEY`. Run `pnpm exec lexaflow translate --dry` to preview without credentials. |
| A key stays pending | Run `pnpm exec lexaflow translate --check --json`. Find its locale, key, and reason in `pendingGroups`. For example, `missing` means that the target value is absent. Exit 3 means work remains. See [pending work and exit codes](https://github.com/kboshold/lexaflow/blob/main/docs/cli.md#exit-codes). |

## Privacy

LexaFlow sends source strings and prompt context to the selected provider. API keys are not logged. With `claude-code` or `codex`, the content goes to Anthropic or OpenAI under your own subscription's terms; see [Subscription providers](https://github.com/kboshold/lexaflow/blob/main/docs/ai-providers.md#subscription-providers-experimental). Google may use content submitted through the Gemini free tier to improve its products. Use a paid tier key for confidential strings and set `tier: 'paid'` so rate limits and billed-cost reports match it.

## License

MIT, see [LICENSE](https://github.com/kboshold/lexaflow/blob/main/LICENSE).
