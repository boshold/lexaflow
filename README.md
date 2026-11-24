<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./lexaflow.svg">
    <img src="./lexaflow-light.svg" alt="LexaFlow" width="600">
  </picture>
</h1>

<p align="center">Translate the messages that changed. Keep the wording your team edited by hand.</p>

<p align="center">
  <a href="#install">Get&nbsp;started</a> ·
  <a href="docs/adopting.md">Existing&nbsp;translations</a> ·
  <a href="docs/cli.md">CLI&nbsp;reference</a> ·
  <a href="docs/configuration.md">Configuration</a>
</p>

Write your messages in JSON, JSON5, or YAML. LexaFlow generates the locale files your Vue i18n, Nuxt i18n, or i18next app reads. You can preview changes and cost before making a provider call.

## Install

Use Node.js 22 (22.22.0 or newer), 24 (24.11.0 or newer), or 26 and above. The packages live on the npm registry. Add the registry to your project's `.npmrc`.

```ini
```

Set `NODE_AUTH_TOKEN` to a GitHub personal access token (classic) with `read:packages` access. Add this line to your user-level `~/.npmrc`.

```ini
```

```sh
pnpm add -D @bosdev/lexaflow @bosdev/lexaflow-library
```

## Quick start

Preview the starter catalog from your project root. You can run all three commands before choosing a provider or setting an API key.

```sh
pnpm exec lexaflow init
pnpm exec lexaflow validate
pnpm exec lexaflow translate --dry
```

In a fresh project, `validate` reports zero errors and the preview lists four pending translations: two sample messages each for German and French.

### Translate your first messages

This example uses Anthropic and writes files that Nuxt i18n can load. The CLI steps also work in a standalone project.

1. Replace the contents of `locales/source/common.json` with these four messages. Use `{{name}}` for a value your app supplies at runtime.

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
   import { defineConfig } from '@bosdev/lexaflow-library'

   export default defineConfig({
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
   })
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

A short label can have two meanings. For an "Open" button, write `"open": { "$value": "Open", "$note": "Button that opens a saved project" }` in the source. Run `pnpm exec lexaflow validate` to catch hints attached to a misspelled key. Have a fluent reviewer check wording that controls access, deadlines or sharing. [Source hints](docs/source-hints-and-plurals.md#source-hints)

## Use the files in Nuxt

In a Nuxt 4 app with `@nuxtjs/i18n` installed, open `nuxt.config.ts` and register the generated files with Nuxt i18n. Merge these options with your existing modules and locales.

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

For languages such as Polish, set `output.pipePlurals` to `cldr` and install matching plural rules so counts like 2, 5, and 22 render correctly. [Vue plural configuration](docs/source-hints-and-plurals.md#vue-i18n-pipe-plurals)

## Set up with an AI agent

Paste this prompt into your coding agent. The [setup instructions](packages/lexaflow/AGENTS.md) also ship in the CLI package.

```text
Follow https://github.com/kboshold/lexaflow/blob/main/packages/lexaflow/AGENTS.md to set up lexaflow in this project. Preserve existing translations and show me the estimate before calling a provider.
```

## Providers

| Provider | Adapter | Credential | Docs |
| --- | --- | --- | --- |
| `anthropic` | `ai` | `ANTHROPIC_API_KEY` | [AI providers](docs/ai-providers.md#ai-quick-start) |
| `openai` | `ai` | `OPENAI_API_KEY` | [AI providers](docs/ai-providers.md#ai-quick-start) |
| `google` | `ai` | `GOOGLE_AI_TOKEN` | [AI providers](docs/ai-providers.md#ai-quick-start) |
| `mistral` | `ai` | `MISTRAL_AI_TOKEN` | [AI providers](docs/ai-providers.md#ai-quick-start) |
| `claude-code` (experimental) | `ai` | Claude Code login | [Subscription providers](docs/ai-providers.md#subscription-providers-experimental) |
| `codex` (experimental) | `ai` | Codex login | [Subscription providers](docs/ai-providers.md#subscription-providers-experimental) |
| DeepL | `deepl` | `DEEPL_API_KEY` | [DeepL](docs/deepl.md) |

## Commands

| Command | What it does | Docs |
| --- | --- | --- |
| `init` | Creates a config and an example source file | [Quick start](#quick-start) |
| `translate` | Translates missing and changed messages; `--dry` estimates, `--check` only reports | [CLI reference](docs/cli.md) |
| `status` | Lists present, missing and outdated messages per locale | [CLI reference](docs/cli.md#cli-basics) |
| `validate` | Checks config, source and output structure | [CLI reference](docs/cli.md#exit-codes) |
| `qa` | Checks the output against the source offline | [Checking the output](docs/qa-checks.md) |
| `review` | Sends values with `qa` findings to the review model and writes verified corrections | [Repairing flagged values](docs/review.md) |
| `adopt` | Accepts existing translations in the lock file | [Existing and hand-written translations](docs/adopting.md) |
| `import` | Converts an existing runtime file into a source file | [CLI reference](docs/cli.md#cli-basics) |
| `glossary suggest` | Drafts glossary entries for review | [Drafting a glossary](docs/glossary-and-notes.md#drafting-a-glossary) |
| `provider` | Chooses the AI provider or lists detected ones | [Choosing a provider](docs/ai-providers.md#choosing-a-provider) |
| `lock setup-git`, `lock merge` | Registers the lock merge driver; merges lock files | [Lock file](docs/lock-file.md), [Namespaces](docs/namespaces.md#moving-from-one-config-per-namespace) |
| `recover` | Finishes or rolls back an interrupted write | [CLI reference](docs/cli.md#exit-codes) |

Run `pnpm exec lexaflow <command> --help` for all options.

## Guides

| If you want to… | Start here |
| --- | --- |
| Keep translations you already have | [Adopt existing catalogs](docs/adopting.md) |
| Run translations or check for pending work in CI | [CI recipes and exit codes](docs/ci-translation.md) |
| Control tone, terminology, plurals, or layout | [Glossary and notes](docs/glossary-and-notes.md) · [Plurals](docs/source-hints-and-plurals.md) · [Namespaces](docs/namespaces.md) |
| Call LexaFlow from your app or a build | [Library API](docs/library.md) · [Nuxt module](docs/nuxt.md) |
| Upgrade or contribute | [Upgrade from 0.9](docs/migration-0.10.md) · [Changelog](CHANGELOG.md) · [Development](docs/development.md) |

[Browse all documentation](docs/README.md)

## Troubleshooting your first run

| What you see | What to check |
| --- | --- |
| Translation reports that a credential is missing | Set the variable named in the error in your shell or project `.env`. For the Anthropic example above, use `ANTHROPIC_API_KEY`. Run `pnpm exec lexaflow translate --dry` to preview without credentials. |
| A key stays pending | Run `pnpm exec lexaflow translate --check --json`. Find its locale, key, and reason in `pendingGroups`. For example, `missing` means that the target value is absent. Exit 3 means work remains. See [pending work and exit codes](docs/cli.md#exit-codes). |

## Privacy

LexaFlow sends source strings and prompt context to the selected provider. API keys are not logged. With `claude-code` or `codex`, the content goes to Anthropic or OpenAI under your own subscription's terms; see [Subscription providers](docs/ai-providers.md#subscription-providers-experimental). Google may use content submitted through the Gemini free tier to improve its products. Use a paid tier key for confidential strings and set `tier: 'paid'` so rate limits and billed-cost reports match it.

## License

MIT, see [LICENSE](LICENSE).
