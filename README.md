# lexaflow

lexaflow translates JSON, JSON5, and YAML source catalogs into Vue i18n, Nuxt i18n, or i18next JSON. Use Anthropic API or your logged-in Claude Code or Codex subscription; Google, Mistral, OpenAI, and DeepL are also supported.

You write messages in one source locale. lexaflow writes the runtime files for every target locale:

- **Source files are the truth.** Messages, context for the translator, length limits and plural forms live in your source files. The output files are generated.
- **Only changed messages are translated.** A lock file records the state of every message per locale. A run translates what is missing or whose source changed, and keeps translations that people edited.
- **Model output is checked.** Each AI translation must keep the placeholders, plural forms, literals and length limits of its source, or it is retried. `lexaflow qa` runs the same and more checks offline, in CI.
- **You see the cost first.** `translate --dry` prints the requests, tokens and an estimated list price without calling the provider. `--max-cost` sets a budget that the estimated cost of a run must fit.

## Install

Supported Node.js versions are `^22.22.0`, `^24.11.0`, or `>=26.0.0`.

The packages are published to the npm registry. Point the `@bosdev` scope at that registry in `.npmrc` and authenticate with a token that can read packages:

```ini
```

```sh
pnpm add -D @bosdev/lexaflow @bosdev/lexaflow-library
pnpm exec lexaflow init
```

`init` creates `lexaflow.config.ts` and `locales/source/common.json`. The config contains commented examples for all AI providers. In a git repo, `init` also ignores `lexaflow.config.local.*`, private transaction artifacts, `.lexaflow-calibration.json` and `.lexaflow-batch.json`, and registers the local lock merge driver. It does not create or change an environment file.

## Quick start

This example translates an English source file into German and French for a Nuxt app with Anthropic.

1. Run `pnpm exec lexaflow init` (see [Install](#install)).

2. Write the source file `locales/source/common.json`. Placeholders in source files use `{{name}}` by default (see [`interpolation`](docs/configuration.md#files-and-locales)):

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

3. `init` wrote a config for DeepL (`adapter: 'deepl'`) with the AI providers commented out. Replace it with:

   ```ts
   import { defineConfig } from '@bosdev/lexaflow-library'

   export default defineConfig({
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
   })
   ```

   `$ANTHROPIC_API_KEY` refers to an environment variable. lexaflow also reads a `.env` file in the working directory. Keep that file out of Git.

4. Check the config and see what a run would cost. Neither command calls the provider or needs the key:

   ```sh
   pnpm exec lexaflow validate
   pnpm exec lexaflow translate --dry
   ```

   Output (shortened):

   ```text
   0 translated, 8 pending, 0 failed
   Pending de (4):
     missing: common::greeting, common::nav.home, common::nav.settings, common::save
   Pending fr (4):
     missing: common::greeting, common::nav.home, common::nav.settings, common::save
   Estimate (anthropic/claude-haiku-5-5, tier: paid)
   Locale      Requests  Input tok  Output tok  Cost
   de                 2      2,135         252  $0.0003 (list $0.0003)
   fr                 2      2,134         252  $0.0003 (list $0.0003)
   Total              4      4,269         504  $0.0007 (list $0.0007)
   ```

5. Translate with a budget, then check the output:

   ```sh
   pnpm exec lexaflow translate --max-cost 1
   pnpm exec lexaflow qa
   ```

lexaflow writes `locales/de.json`, `locales/fr.json`, the source locale file `locales/en.json`, and the lock file `.lexaflow-lock.json`. `locales/de.json` then looks like this (the wording comes from the model):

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

Commit the config, the source files, the output files and the lock file. When you change `"save"` in the source, the next `translate` sends only that message. `translate --check` exits with code 3 while work is pending, which is useful in CI.

Projects that already have translations should import and adopt them instead of translating everything again, see [Existing and hand-written translations](docs/adopting.md).

## Set up with an AI agent

A coding agent such as Claude Code or Codex can do the setup in an existing project: find the i18n framework and locale files, write the config, keep existing translations, and show you the estimate before anything is paid. Copy this prompt into the agent. The same text ships with the CLI as [`AGENTS.md`](packages/lexaflow/AGENTS.md) (`node_modules/@bosdev/lexaflow/AGENTS.md`).

```text
Set up lexaflow in this project. lexaflow translates i18n source files (JSON, JSON5, YAML) into vue-i18n, nuxt-i18n or i18next JSON with an AI provider or DeepL. Documentation: https://github.com/kboshold/lexaflow#readme

Rules for the whole task:
- Never print, log, or commit an API key or package token. Do not read .env files. Refer to keys only through environment variable names.
- Do not run a command that sends text to a translation provider before I agree to the estimate.
- Do not use --force, --reset-lock, --prune or --human-edits replace unless I ask for it.
- Run the CLI through the project's package manager: "pnpm exec lexaflow", "npx lexaflow", "yarn lexaflow" or "bunx lexaflow". Below, "lexaflow" means that command.

1. Check the environment.
   - Run "node --version". lexaflow needs Node.js ^22.22.0, ^24.11.0 or >=26.0.0. If the version does not match, stop and tell me.
   - Find the package manager from the lock file (pnpm-lock.yaml, package-lock.json, yarn.lock, bun.lock or bun.lockb) or the "packageManager" field in package.json.

2. Configure the package registry. The packages are on the npm registry under the @bosdev scope.
   - Add these two lines to the project's .npmrc (create it if needed, keep existing lines):
     The second line references an environment variable, not a token, so the file can be committed. If the package manager does not read .npmrc, set the same scope registry and token variable in its own config file.
   - Ask me to set NODE_AUTH_TOKEN in my shell to a GitHub token that can read packages. Never write the token into a file.

3. Install the packages as dev dependencies, for example "pnpm add -D @bosdev/lexaflow @bosdev/lexaflow-library". For a Nuxt project, ask whether I also want the Nuxt module @bosdev/lexaflow-nuxt.

4. Run "lexaflow init". It creates lexaflow.config.ts and, if missing, the example locales/source/common.json, adds ignore entries to .gitignore and registers the lock merge driver in a git repository. It stops if any lexaflow.config.* file already exists (for example lexaflow.config.mts or .json); then edit the existing config instead.

5. Find the i18n setup and edit lexaflow.config.ts.
   - outputFormat: "nuxt-i18n" if package.json has @nuxtjs/i18n, "vue-i18n" if it has vue-i18n, "i18next" if it has i18next or react-i18next. init already guessed it; check the guess.
   - Find the existing locale files (for example locales/, i18n/locales/, src/locales/, public/locales/) and the locale the team writes in. Ask me if the source locale is not clear.
   - Set sourceLocale, targetLocales (all other locales), sourceFiles (globs of the lexaflow source files) and outputDir.
   - Output paths: by default all namespaces of a locale go to {outputDir}/{locale}.json. Use output.namespaceMode: 'separate' for {outputDir}/{locale}/{namespace}.json, or output.path for another pattern, so that the outputs are the files the app already loads. Each source file is one namespace, named after its basename.
   - Placeholders in source files use {{name}} by default. lexaflow writes {name} for vue-i18n and nuxt-i18n output.

6. Create the source files.
   - If the project already has runtime files for the source locale, convert each one into a source file: "lexaflow import --format <outputFormat> --input <runtime file> --output <source file> --locale <sourceLocale>". Then delete the example locales/source/common.json if it is not used.
   - If there are no locale files yet, keep or adapt the example source file.
   - Run "lexaflow validate" and fix all errors.

7. Keep existing translations. Do not translate them again.
   - Run "lexaflow status" to see present, missing and untracked values per locale.
   - Ask me whether the existing translations were written by people or by a machine. Add locales that people write and maintain to handWrittenLocales in the config.
   - Run "lexaflow adopt --locales <list> --dry" for the locales that already have translations, show me the counts, then run it without --dry. Add "--origin machine" for machine-made locales, so they are retranslated when the source changes; never for hand-written locales. adopt only updates the lock file and never changes wording.

8. Configure the provider I name. If I did not name one, ask.
   - init wrote adapter: 'deepl' and a commented-out ai block. For an AI provider, set adapter: 'ai' and ai: { provider: '<name>', apiKey: '$<VARIABLE>' } (uncomment the block and set provider, or replace it). Names and variables: anthropic ANTHROPIC_API_KEY, openai OPENAI_API_KEY, google GOOGLE_AI_TOKEN, mistral MISTRAL_AI_TOKEN. For claude-code or codex there is no key: install @anthropic-ai/claude-agent-sdk or @openai/codex-sdk as a dev dependency and ask me to log in to the Claude Code or Codex CLI. These two are experimental and only for local use.
   - DeepL: set adapter: 'deepl' and deepl: { apiKey: '$DEEPL_API_KEY' }.
   - Ask me to set the variable in my shell or in a .env file in the project root. Check that .env is listed in .gitignore before I put a key there. Remove the deepl block from the config if another provider is used.

9. Estimate the cost. Run "lexaflow translate --dry --non-interactive". It sends nothing and writes nothing. Show me the pending counts and the Estimate table. If no Estimate table is printed, the provider is not selected: check ai.provider. Ask me whether to continue and what budget to use.

10. Translate only after I agree: "lexaflow translate --non-interactive --max-cost <usd>". Exit code 4 means a budget, quota or plan limit stopped the run; completed translations are saved and the same command continues later. Exit code 1 means some values failed; show me the errors.

11. Check the result.
   - "lexaflow qa": offline checks of the output against the source. Exit code 1 means errors. Show me the summary.
   - "lexaflow validate": config, source and output structure.
   - "lexaflow translate --check": exit code 3 means work is still pending.

12. Summarise for me: the files you created or changed (config, .npmrc, .gitignore, .gitattributes, source files, output files, .lexaflow-lock.json), the locales and how many values were adopted and translated, the estimated and reported cost, the qa findings, and anything I still need to do. Remind me to commit lexaflow.config.ts, the source files, the output files, .lexaflow-lock.json and .gitattributes, and not to commit lexaflow.config.local.* or .env.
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
| `init` | Creates a config and an example source file | [Install](#install) |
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

## Documentation

- [Documentation index](docs/README.md)
- [CLI reference](docs/cli.md): commands, config lookup, translation modes, CI use, exit codes, JSON output
- [Configuration](docs/configuration.md): all config fields
- [AI providers](docs/ai-providers.md): providers, settings, estimates, budgets, prompt caching, Message Batches
- [Glossary, term notes and instructions](docs/glossary-and-notes.md)
- [Source hints and plurals](docs/source-hints-and-plurals.md)
- [DeepL](docs/deepl.md)
- [Checking the output](docs/qa-checks.md): `qa`
- [Repairing flagged values](docs/review.md): `review` and review memory
- [Lock file](docs/lock-file.md)
- [Existing and hand-written translations](docs/adopting.md)
- [Namespaces and file layout](docs/namespaces.md)
- [Library use](docs/library.md)
- [Nuxt module](docs/nuxt.md)
- [Translating in CI](docs/ci-translation.md)
- [Development](docs/development.md): tests and release validation
- [Changelog](CHANGELOG.md)
- Migration guides: [0.7 to 0.8 (lock v8)](docs/migration.md), [0.8 to 0.9](docs/migration-0.9.md), [0.9 to 0.10](docs/migration-0.10.md)

## Privacy

lexaflow sends source strings and prompt context to the selected provider. API keys are not logged. With `claude-code` or `codex`, the content goes to Anthropic or OpenAI under your own subscription's terms; see [Subscription providers](docs/ai-providers.md#subscription-providers-experimental). Google may use content submitted through the Gemini free tier to improve its products. Use a paid tier key for confidential strings and set `tier: 'paid'` so rate limits and billed-cost reports match it.

## License

MIT, see [LICENSE](LICENSE).
