# lexaflow

lexaflow translates source locale files with DeepL or an AI model from Google, Mistral, Anthropic, or OpenAI. It can also run your own logged-in Claude Code or Codex CLI (experimental). It supports JSON, JSON5, and YAML sources and emits vue-i18n, i18next, or nuxt-i18n JSON.

## Install

Node.js 22.18 or newer is required.

The packages are published to the npm registry. Point the `@bosdev` scope at that registry in `.npmrc` and authenticate with a token that can read packages:

```ini
```

```sh
pnpm add -D @bosdev/lexaflow @bosdev/lexaflow-library
pnpm exec lexaflow init
```

`init` creates `lexaflow.config.ts` and `locales/source/common.json`. The config contains commented examples for all AI providers. In a git repo, `init` also adds `lexaflow.config.local.*` to `.gitignore`. It does not create or change an environment file.

## CLI basics

```sh
pnpm exec lexaflow translate
pnpm exec lexaflow translate --dry
pnpm exec lexaflow translate --locales de,fr --keys 'checkout.*'
pnpm exec lexaflow translate --watch
pnpm exec lexaflow translate --check
pnpm exec lexaflow status --locales de
pnpm exec lexaflow validate
pnpm exec lexaflow qa --locales de
pnpm exec lexaflow review --locales de --dry
pnpm exec lexaflow adopt --locales de
```

`translate` also accepts `--force`, `--include-adopted`, `--reset-lock`, `--prune`, `--provider <name>` (adapter), `--ai-provider <name>`, `--ai-model <id>`, `--max-cost <usd>`, `--check`, `--non-interactive`, `--ci`, `--verbose`, `--quiet`, and `--config <path>`.

Every command finds its config file in this order: its own `--config <path>`, a global `--config <path>` before the command name (`lexaflow --config i18n/lexaflow.config.ts qa`), the `LEXAFLOW_CONFIG` environment variable, then the default lookup (`lexaflow.config.*` in the working directory). An explicit path (flag or variable) that does not exist stops with `Config file not found` and exit code 2. In a monorepo, set `LEXAFLOW_CONFIG` once in the script instead of repeating the flag:

```json
{ "scripts": { "i18n": "LEXAFLOW_CONFIG=i18n/lexaflow.config.ts lexaflow" } }
```

`defineConfig` accepts the config as written in the file: nested fields with a default (such as `output.namespaceMode` or `interpolation.suffix`) may be left out. `provider` chooses or lists AI providers. `lock merge` copies older lock files into the current one (see "Namespaces and file layout"). `import` imports an existing vue-i18n, i18next, or nuxt-i18n file and writes JSON, JSON5 or YAML depending on the `--output` extension.

For CI:

- `--check` translates and writes nothing. It exits with code 3 when any translation is pending, and 0 otherwise. It needs no provider or API key. Use it for an "are all translations up to date?" job.
- `--non-interactive` never shows a prompt, also in a terminal. Without a terminal there is no prompt anyway. Use it in a job that translates and commits the result.
- `--ci` is kept for existing setups: no prompts, and the command exits with an error after translating when anything was translated or failed.

`translate` needs a provider and API key only when something is pending. A run where nothing needs translation, for example `--keys` that match nothing, regenerates the output without them. Run `pnpm exec lexaflow --help` or `pnpm exec lexaflow <command> --help` for the full syntax.

## Adopting existing translations

`translate` treats every key without a lock entry as new and every output value that differs from the lock as drift, and translates both. To keep translations you already have, or hand edits made later, run `adopt` first:

```sh
pnpm exec lexaflow adopt --locales en
pnpm exec lexaflow adopt --locales en --dry
```

`adopt` reads the current output files for the given locales and writes only the lock file. For each source key that has a value in the output:

- no lock entry, or a different target hash: the value is accepted as translated for the current source text
- target hash already matches: the entry stays as it is, so a key whose source text changed is still retranslated
- keys without a value in the output are left alone and get translated by the next `translate`

When `adopt` accepts a value for a key whose source text changed, the targets of the other locales of that key are removed from the lock, so they get retranslated too. [Hand-written locales](#hand-written-locales) keep theirs, marked as `outdated`.

The command prints one line per locale with the number of adopted, unchanged and missing keys. `--dry` prints the same counts and writes nothing. `adopt` never needs an AI provider or API key. Running it before each `translate` makes hand edits permanent.

A value that replaces a translation already recorded in the lock is a hand edit. The lock marks it as adopted for that locale, and `translate --force` keeps it. Pass `--include-adopted` together with `--force` to retranslate hand edits too. Adopting onto an empty lock, or for a locale without a recorded translation, creates a baseline and marks nothing. When the source text of a key changes and `translate` translates it for one locale, the marks and the recorded translations of all other locales of that key are dropped, so every locale is retranslated, hand edits included.

## Hand-written locales

Some projects keep one target locale written by people, for example English next to a German source, and let the AI translate the others. List such locales in `handWrittenLocales`; every entry must also be in `targetLocales`:

```ts
export default defineConfig({
  sourceLocale: 'de',
  targetLocales: ['en', 'fr', 'cs'],
  handWrittenLocales: ['en'],
})
```

For a hand-written locale, `translate` decides from the output file what to do:

- a key without a value in the output file is translated
- a key whose source text changed is retranslated only while its value still equals the value recorded in the lock
- a value without a lock record, and a value that differs from the lock (a hand edit), is kept as it is and recorded in the lock the way `adopt` records it; when that moves the source hash of a key, the other locales of the key are retranslated
- when another locale is translated (or adopted) for a changed source text first, the recorded translation of the hand-written locale is kept and listed as `outdated` in the lock; the value is retranslated while it still equals that record, and kept as a hand edit once it was edited

Nothing else touches these locales: no drift retranslation, no [count message](#count-messages) rule, no review (neither `lexaflow review`, also with `--locales`, nor the review pass of `translate`). `--force` and `--include-adopted` do not apply: a plain `--force` prints an info line and `--force --locales en` a warning, and in both cases only missing and source-changed values are translated. `translate --check` counts only missing and source-changed values, `status` marks the locale as hand-written, and `review` reports the values as `skipped.handWritten`. `qa` checks the locale as before, and its values still count as an existing translation for count message detection. `--dry` and `--check` write nothing, also no lock record.

A value that is present in the file counts as present whatever its shape: a plural value with another number of forms than the source or the locale's full set, a plain string where the source has variants, a number or null. It is kept byte for byte, never sent, and `translate` reports it in one info line; `qa` reports plural values with an unexpected number of forms as `pipe-plurals`. A hand-written file that is not valid JSON stops `translate` with an error instead of being rewritten.

Keys in the files of a hand-written locale that are not in the source are kept when the file is written, in the configured key order, and `translate` reports them in one line (`en: 2 key(s) not in the source, kept; remove them by hand or with --prune`). `--prune` removes them. In other locales such keys are dropped whenever the file is written, as before.

To hand a locale to the AI, remove it from the list. Its values are then treated like AI values again: values with a plain baseline are retranslated by `--force`, can be queued by the count message rule and are sent by `review`; only hand edits keep the `adopted` marker. Values listed as `outdated` are retranslated.

Difference to `adopt`: `adopt` is a one-off command that accepts the current files; a hand edit made after it is drift again until `adopt` runs once more, and a value accepted as a baseline is retranslated by `--force` and sent by `review`. `handWrittenLocales` applies those rules on every `translate`, so running `adopt` before `translate` is no longer needed for these locales (it stays harmless).

## Lock file

The lock file records a hash of each source text and of each translation. It is written in a fixed layout so that branches merge cleanly:

- entries sorted by id (code-unit order), one line per entry, with a trailing newline
- no timestamps, so a run that changes nothing leaves the file untouched
- adopted hand edits are listed per entry in `adopted`
- locales whose value was written as a count message (see [Count messages](#count-messages)) are listed in `count`
- values of [hand-written locales](#hand-written-locales) whose recorded translation belongs to an older source text (another locale was translated for the new text first) are listed in `outdated`
- values the reviewer accepted (see [Review memory](#review-memory)) are listed in `reviewed`: per locale a short hash of the value and the accepted check names (`"de":"a1b2c3d4e5f6:glossary,unchanged"`), so the lock grows by about 30 to 50 bytes per reviewed value and locale
- a fixed last line `"~": null`, so every entry line ends with a comma and adding an entry never changes another line

```json
{
  "version": 7,
  "entries": {
    "common::nav.home::::": {"sourceHash":"a1b2c3d4e5f6","targets":{"de":"f1a2b3c4d5e6","fr":"0a1b2c3d4e5f"},"adopted":["fr"]},
    "~": null
  }
}
```

A line-based git merge conflicts when two branches add entries at the same place or edit neighboring entries. Register the lexaflow merge driver once per clone, from the project root (where the config lives), to merge the lock per entry instead:

```sh
pnpm exec lexaflow lock setup-git
```

It adds `<lock file> merge=lexaflow` to `.gitattributes` (commit it) and sets `merge.lexaflow.driver` to `npx --no-install lexaflow lock merge-driver %O %A %B` in the local git config (`--command 'pnpm exec lexaflow'` changes the command). `lexaflow init` does this for new projects. Git config is not shared, so every clone runs `lock setup-git` once, for example from a `prepare` script.

The driver reads the three versions of the lock and merges each entry: additions, deletions and edits from either side are kept, and when both sides kept an entry's source hash, their target hashes, `adopted` and `outdated` markers and `reviewed` hashes are merged per locale and their `count` lists are joined. A `reviewed` memory changed on both sides joins the accepted checks when both are for the same value, and otherwise keeps ours, without a conflict: at worst one value is reviewed once more. When both sides changed the same entry differently, it keeps ours, prints the id and exits with 1, so git reports a conflict in a file that is still valid JSON. Check such an entry of a [hand-written locale](#hand-written-locales) by hand: the kept side can record an old value, and the value in the file then counts as a hand edit. Check the listed ids, run `lexaflow status` (and `translate` if it reports changes), then `git add` the lock. Without the driver, git falls back to its text merge, which reports such cases as ordinary conflicts.

The end line `"~": null` keeps every entry line ending with a comma, so adding an entry changes one line in the diff.

Lock files from earlier versions (v1 to v6) are read and rewritten as v7 on the next write. Lexaflow 0.6.0 stops on a v7 lock with a message that asks for an upgrade; 0.5.0 and older report it as "not a valid lock at version" and suggest deleting it. Do not delete it; upgrade every developer and CI job to the new version together. A lock with a version newer than the installed Lexaflow knows fails with a message that names both versions. A lock file that exists but cannot be read, for example because of unresolved merge conflict markers, stops `translate` and `adopt` with exit code 2 and names the file. Resolve the conflict, or pass `--reset-lock` to start from an empty lock on purpose (with `adopt`, that accepts every current output value as the baseline).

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

The `ai` adapter can use six providers. Four call a vendor API with your API key. The other two, `claude-code` and `codex`, are experimental: they run your own logged-in Claude Code / Codex CLI on your machine (see [Subscription providers](#subscription-providers-experimental)).

| Provider | Kind | Credential | Default model | Install |
| --- | --- | --- | --- | --- |
| `google` | API | `GOOGLE_AI_TOKEN` | `gemini-3.6-flash` | included |
| `mistral` | API | `MISTRAL_AI_TOKEN` | `mistral-small-latest` | included |
| `anthropic` | API | `ANTHROPIC_API_KEY` | `claude-haiku-5-5` | included |
| `openai` | API | `OPENAI_API_KEY` | `gpt-6-luna` | included |
| `claude-code` | Subscription | Claude Code login (Claude subscription) | `claude-haiku-5-5` | `pnpm add -D @anthropic-ai/claude-agent-sdk` |
| `codex` | Subscription | Codex login (ChatGPT subscription) | `gpt-6-luna` | `pnpm add -D @openai/codex-sdk` |

For Google Gemini, put the key in `.env`:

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

`adapter` defaults to `'ai'` when the config has an `ai` section and no `deepl` section; otherwise it defaults to `'deepl'`.

The estimate counts tokens offline with the `o200k_base` encoding, adds the JSON the model returns around each item, and prices every request on its own, so a long-prompt price tier only applies when a single request exceeds it. For Anthropic it also multiplies the counts by a calibrated factor (1.08) and adds a fixed 1,300 input tokens per request. It is an approximation; the usage summary after the run shows the measured numbers.

The other API providers work the same way. Set the provider's variable from the table and change `provider` and `apiKey`, for example `provider: 'anthropic'` with `apiKey: '$ANTHROPIC_API_KEY'`. If you leave `apiKey` out, lexaflow reads the provider's variable from the environment.

Environment references must match `$NAME`. An unset reference is a config error. Use `$$NAME` when the literal value must be `$NAME`.

### Settings per provider

When a team uses more than one provider, put each provider's settings in `ai.providers` in the shared config and leave `ai.provider` out. Every developer then picks a provider for themselves (see [Choosing a provider](#choosing-a-provider)), and only that provider's settings are used.

```ts
// lexaflow.config.ts (shared, committed)
export default defineConfig({
  // ...
  adapter: 'ai',
  ai: {
    // provider omitted: every developer chooses; or set a team default here
    providers: {
      'google': { model: 'gemini-3.6-flash', apiKey: '$GOOGLE_AI_TOKEN', tier: 'free' },
      'mistral': { model: 'mistral-small-latest', apiKey: '$MISTRAL_AI_TOKEN' },
      'anthropic': { model: 'claude-haiku-5-5', apiKey: '$ANTHROPIC_API_KEY' },
      'openai': { model: 'gpt-6-luna', apiKey: '$OPENAI_API_KEY' },
      'claude-code': { model: 'claude-haiku-5-5' },
      'codex': { model: 'gpt-6-luna' },
    },
    review: true,
    formality: 'prefer_more',
  },
})
```

Each entry accepts `model`, `reviewModel`, `apiKey`, `tier`, `reasoning`, `reviewReasoning`, `rateLimit`, and `batchSize`. Settings outside `providers`, such as `review`, `formality`, or `glossary`, apply to every provider. Only the selected provider's environment references are resolved, so a teammate's unset key does not break your run.

The flat shape from earlier versions is still valid. `ai: { provider: 'google', model: 'gemini-3.6-flash', apiKey: '$GOOGLE_AI_TOKEN', tier: 'free' }` is the same as `providers.google = { model, apiKey, tier }` with `google` selected.

The Nuxt module and `createEngine` read `ai.providers` and the provider's key variable the same way. They never show the picker, so set `ai.provider` or `LEXAFLOW_AI_PROVIDER`.

### Choosing a provider

lexaflow takes the first of these that is set:

1. `--ai-provider <name>` on the command line
2. The `LEXAFLOW_AI_PROVIDER` environment variable
3. `ai.provider` in a local config, `lexaflow.config.local.*` (`.json`, `.ts`, `.mts`, `.js`, or `.mjs`; the picker writes `.json`)
4. `ai.provider` in the shared `lexaflow.config.ts`
5. The interactive picker, in a terminal only

The model follows the same idea: `--ai-model <id>`, then `LEXAFLOW_AI_MODEL`, then `ai.providers.<name>.model` (local over shared), then the provider default.

```sh
pnpm exec lexaflow translate --ai-provider anthropic
LEXAFLOW_AI_PROVIDER=openai LEXAFLOW_AI_MODEL=gpt-6-luna pnpm exec lexaflow translate
```

`lexaflow.config.local.json` sits next to the shared config and is meant for one developer. It is merged over the shared config, so it can also override other settings:

```json
{ "ai": { "provider": "claude-code" } }
```

When no provider is set and the command runs in a terminal, `translate` shows a picker with every provider and what lexaflow found on your machine: API keys in the environment, installed SDKs, and CLI logins. Detection never sends a translation request. The picker can save your choice to `lexaflow.config.local.json`, and in a git repo it adds `lexaflow.config.local.*` to `.gitignore` if the file is not ignored yet. `lexaflow init` adds the same entry.

Run the picker again, or list what was detected without a prompt:

```sh
pnpm exec lexaflow provider
pnpm exec lexaflow provider --list
pnpm exec lexaflow provider --list --json
```

Without a terminal, or with `--non-interactive`, `--check` or `--ci`, there is no picker. If nothing selects a provider and something needs translation, the run fails with `AI_PROVIDER_UNRESOLVED` and exit code 2. In CI, set `LEXAFLOW_AI_PROVIDER` or pass `--ai-provider`, and use an API provider. `status` and `validate` never need a provider.

Switching providers does not retranslate existing strings. The lock file tracks source text, not which provider translated it.

### Subscription providers (experimental)

`claude-code` and `codex` run your own logged-in Claude Code / Codex CLI through the vendor's agent SDK. They are meant for local use by a developer who already has a Claude or ChatGPT subscription. CI should use an API provider with an API key.

1. Install the SDK in your project. Users of the other providers do not need it.
   ```sh
   pnpm add -D @anthropic-ai/claude-agent-sdk   # claude-code
   pnpm add -D @openai/codex-sdk                # codex
   ```
2. Log in once with the vendor CLI. For Claude Code, run `claude` and log in with your Claude subscription. For Codex, run `codex login` and sign in with ChatGPT. A login that uses an API key instead of a subscription is rejected with `AI_NOT_LOGGED_IN`.
3. Select the provider, for example with `pnpm exec lexaflow provider` or `--ai-provider claude-code`.

Before the first request, lexaflow checks that the SDK can be imported, that the CLI starts, and that you are logged in. Failures stop the run with `AI_SDK_MISSING`, `AI_CLI_MISSING`, or `AI_NOT_LOGGED_IN` and exit code 2, and the message names the install or login command. lexaflow never reads or stores your login tokens. The vendor CLI handles them.

Your translation content goes to Anthropic or OpenAI under your own account's terms, and consumer subscriptions can have different data-use defaults than API accounts. Read the vendor's terms before you use a subscription this way:

- Claude Code: https://code.claude.com/docs/en/legal-and-compliance
- Codex: https://learn.chatgpt.com/docs/auth

The agent runs locked down. All tools are disabled and it works in a new, empty temporary directory. Claude Code loads no project settings, hooks, MCP servers or memory files. Codex runs with a read-only sandbox and no network or web search. Both CLIs get a clean environment with only `PATH`, `HOME`, `LANG` and, for Claude Code, a few fixed switches, so no API key or other shell variable reaches them. If a response still contains tool activity, the run aborts with `AI_AGENT_TOOL_USE` and nothing from that batch is used.

Subscription runs send at most two requests at a time. The usage report shows `tier: subscription` and a cost of $0, with the list price of the same tokens next to it when lexaflow has a price for the model (otherwise `n/a`). `--max-cost` and `translation.maxCost` still apply to that list price when lexaflow has a price for the model. Without a price, lexaflow warns once and runs without the cap. Codex adds a fixed overhead of about 12,000 input tokens to every request, so `codex` uses batches of 80 items by default. When the plan's usage limit is reached, the run stops like a quota stop: completed translations are saved and the command exits with code 4.

If you have Claude Max, Ultra, or Team, your plan's monthly API credits work with the `anthropic` provider and a Console API key. See https://support.claude.com/en/articles/17154008-monthly-api-credits-for-max-ultra-and-team-plans.

### AI settings

| Field | Default | Purpose |
| --- | --- | --- |
| `provider` | none | `google`, `mistral`, `anthropic`, `openai`, `claude-code`, or `codex`. Optional; see [Choosing a provider](#choosing-a-provider) |
| `providers` | none | Settings per provider; see [Settings per provider](#settings-per-provider) |
| `model` | provider default | See the provider table |
| `apiKey` | provider variable | Key value or an environment reference. Falls back to the provider's environment variable. Not used by subscription providers |
| `tier` | provider default | `free` or `paid`; selects rate-limit defaults and billed-cost reporting. Defaults to `free` for Google and Mistral and `paid` for Anthropic and OpenAI. Subscription runs always report `subscription` |
| `reasoning` | `none` | Translation reasoning: `provider-default`, `none`, `minimal`, `low`, `medium`, or `high` |
| `review` | `true` | Second pass that returns corrections only: `true` reviews every batch, `'flagged'` only the items the [qa checks](#checking-the-output) flag, `false` none |
| `reviewModel` | translation model | Optional separate model for review |
| `reviewReasoning` | `low` | Review reasoning, with the same choices as `reasoning` |
| `temperature` | `0.2` | Generation temperature from 0 to 1. Not sent to models that reject it (Claude 5 models, Claude Opus 4.7 and 4.8, OpenAI o-series, GPT-5 and GPT-6) or to subscription providers |
| `formality` | `prefer_more` | `default`, `more`, `less`, `prefer_more`, or `prefer_less` |
| `formalityPerLocale` | `{}` | Formality override by target locale |
| `glossary` | `{}` | Source-to-target term map by target locale |
| `termNotes` | `{}` | Source term to a note on its meaning in this product (at most 200 characters), optionally with further source forms. See [Term notes](#term-notes) |
| `customInstructions` | `[]` | Product or style instructions added to the prompt; a list for every locale, or a map with `'*'` plus lists per target locale |
| `includeKeyContext` | `true` | Sends the translation key path as context |
| `batchSize` | `40` (`80` for `codex`) | Items per request, from 1 to 100 |
| `adaptiveBatch` | `true` | Halves the batch size of a locale while batches keep failing verification, down to 5. See [Echo rejection](#echo-rejection) |
| `echoThreshold` | `0.8` | Rejects a translation that keeps this share of the source words unchanged, from 0 to 1; `1` turns near echoes off. See [Echo rejection](#echo-rejection) |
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
  termNotes: { Mouse: 'the pointing device, never the animal' },
  customInstructions: ['Do not translate the product name Lexaflow.'],
  includeKeyContext: true,
  batchSize: 40,
  echoThreshold: 0.8,
  adaptiveBatch: true,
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

Besides placeholders, literals, plural forms and length, a fresh translation fails its checks when it has a certain `encoding` finding or a letter of a script the target locale does not use that is neither in the source nor in a `qa.script.allow` entry (a word that mixes Latin and Cyrillic letters is only reported by `qa`). An `encoding` finding is certain when it comes from a code page of another script, is a control character or U+FFFD, covers three or more bytes, or is a chain of three or more adjacent pairs of the locale's own code page (`Р”Р°Р№`). Shorter own-script findings (one pair after a lower-case letter, two adjacent pairs, the two-pair rule) are reported by `qa` but not rejected, because rare real words have the same shape. It is retried with the problem named; a review correction with such characters is dropped. Setting `qa.severity.encoding` or `qa.severity.script` to `'off'` turns the rejection off too. Hand-written locales are not changed by this: only their missing and outdated values are translated, and those are checked like any other translation.

With `failureMode: 'continue'`, a value that fails its checks after all retries keeps its previous output and lock entry; a new key stays out of the output. Both are reported and the run exits with 3.

### Custom instructions per locale

`customInstructions` also accepts a map. The `'*'` list goes to every locale; a locale's own list is added after it, only in requests for that locale:

```ts
customInstructions: {
  '*': ['Keep the tone short and neutral.'],
  es: ['Keep the capital letter of glossary terms that form a whole label.'],
  pl: ['After numbers, use the noun form that fits the number.'],
},
```

The list form is unchanged. With per-locale entries, each locale gets its own instructions and prompt cache key, in the translation and review passes and in the `--dry` estimate.

### Term notes

A short label often has a meaning in the product that the model cannot guess from the label alone. `termNotes` explains a source term once, in English, for every target locale, also for locales added later:

```ts
ai: {
  termNotes: {
    Mouse: { note: 'the pointing device, never the animal', forms: ['Mice'] },
    Schloss: { note: 'a lock on a door or a bike, never a castle', forms: ['Schlösser', '*schloss'] },
    Fahrradschloss: 'a lock for a bike, with a chain or a bar',
  },
},
```

A note is a string of at most 200 characters, or `{ note, forms }` with up to 20 further source forms that get the same note.

A note goes into a request only when the source of one of its items contains the term or one of its forms, case-insensitive:

- The term and a plain form match as whole words with the endings the source language allows, as in the target side of the [`glossary` check](#checking-the-output) (`mouses` matches `Mouse`, `Schlosses` matches `Schloss`). A term or form of three letters or fewer matches as a whole word only, also in German (`Pin` does not match `Pine` or `pins`, `Ast` does not match `Astes`); list its inflected forms as plain forms (`Äste`).
- German takes only case and plural endings (`-e`, `-en`, `-n`, `-s`, `-es`, `-er`, `-ern`, `-nen`, `-ns`, `-ens`), so a derivation such as `-ung` or a longer compound does not match.
- Irregular and umlaut plurals do not match the term; list them as plain forms (`Mice`, `Schlösser`).
- A form that starts with `*` matches the end of a longer word, with the same endings: `*schloss` matches `Türschloss` and `Türschlosses`, the term as the head of a compound. A form that ends with `*` matches the start of a word: `Schloss*` matches `Schlossfalle`. `*` alone or inside a form is a config error.
- When the notes of two terms match the same word, only the longer match counts: `Fahrradschloss` gets its own note and not the one of `Schloss`. The note of `Schloss` is still sent when `Schloss` or another compound occurs elsewhere in the batch.

The request carries each matching note once, under its term, and one rule: follow the notes when choosing the word, never copy them into the translation. Translate, review, the flagged review and `glossary suggest` requests get them. A request whose batch contains no term is the same as without notes. The `--dry` estimate counts the note tokens.

A note and a glossary entry for the same term are both sent: the glossary fixes the word for a locale, the note explains the meaning for every locale.

Each matching note adds about 20 to 25 tokens to a batch, and the rule about 27 more once per batch. `customInstructions` go into every request. Prefer a note over a long list of definitions in `customInstructions`.

Adding or changing a note does not make values pending, so existing translations stay as they are. `lexaflow review` does not apply it either: it checks only values with a qa finding and skips values in the review memory unless `--recheck` is set. To apply a note to every value that contains the term, translate those keys again with `lexaflow translate --force --keys <pattern>`. Find the keys by searching the source files for the term and its forms (for example `grep -rin 'schloss' i18n/source`). `--keys` takes one glob pattern; list several keys with braces, for example `--keys '{door.lock,bike.lock_*}'`.

### Drafting a glossary

`ai.glossary` maps source terms to target terms per locale; only terms that occur in a batch are sent. `glossary suggest` drafts these entries into a file for review:

```sh
pnpm exec lexaflow glossary suggest --locales tr,pl --out i18n/glossary.json --from-glossary es
pnpm exec lexaflow glossary suggest --locales tr,pl --out i18n/glossary.json --from-glossary es --reference-mode none
pnpm exec lexaflow glossary suggest --locales es,fr --out i18n/glossary.json --max-terms 80 --dry
```

- With `--from-glossary <locale>`, the terms are the keys of that locale's `ai.glossary`. This is the usual case: one reviewed list, carried over to the other locales. `--reference-mode` sets what the request carries besides the term:
  - `hint`: the reviewed translation as the meaning of the term, with the instruction not to copy it unless it is a proper noun.
  - `pivot` (default when `ai.glossary` has an `en` locale and the source is not English): the hint plus the English glossary entry, for example `Kran` with `Meaning (es translation; ...): Grúa` and `English: Crane`.
  - `none`: the term alone.

  When more than 30% of a locale's suggestions equal the reference translation and the locale belongs to another language family (for example Turkish with a Spanish reference), the command prints a warning naming the locale. References equal to the term, such as product names, do not count. Locales of the same family are not warned: Portuguese suggestions that equal a Spanish reference are often simply correct.
- Without it, the terms are extracted from the source: short labels (up to three words, no placeholders) that occur in at least two source values, as the whole value or inside a longer one. The most frequent come first, up to `--max-terms` (default 50).
- The terms are translated once per locale with the configured adapter, with a source value that uses the term as a note. All terms of a locale share batches (`batchSize` items per request). Custom instructions, formality and the review pass apply as for normal translations.
- Existing entries are kept: entries of `ai.glossary` and of the output file are never overwritten; only missing terms are added. The file gets only its own entries plus the new suggestions; entries of `ai.glossary` stay in the config and are not copied. Other locales in the file are kept too.
- The output is JSON, JSON5 or YAML (by extension). With one locale it is a flat `{ "<term>": "<translation>" }` map (an existing per-locale file keeps its shape); with several locales, or with `--wrap`, it is `{ "<locale>": { "<term>": "<translation>" } }`. The command never edits the config. Review the file, then import it:

```ts
import glossary from './i18n/glossary.json'
import tr from './i18n/glossary/tr.json' // written with --locales tr

export default defineConfig({
  ai: { glossary: { ...glossary, tr } },
})
```

`--dry` prints the term count and the estimate and sends nothing. `--max-cost <usd>` stops before sending when the estimate is above the cap, and caps the requests as in `translate`. Exit codes match `translate`: 2 for usage or config errors, 3 when some terms failed, 4 when a budget or quota stopped the run.

`gemini-3.6-flash` is the Google default. Use `gemini-3.7-flash` for a quality upgrade. `mistral-small-latest` is the Mistral default. Use `mistral-medium-latest` for a quality upgrade.

The translation pass requests no reasoning by default. A model can raise this to its supported minimum. Claude Code has no "none" level, so `claude-code` maps `none`, `minimal` and `low` to its lowest effort, and `codex` maps `none` to `minimal`. For `anthropic` and `openai`, the assumption that the default models accept no reasoning has not been tested against the live APIs yet. The review pass uses low reasoning and the same model unless `reviewModel` is set. Disable the extra request with `review: false` if request count matters more than the review pass.

### Reviewing only flagged items

`review: 'flagged'` reviews only the items that need it. After every batch of a locale is translated, the warning checks of [`qa`](#checking-the-output) run on each translation: glossary term missing, value unchanged, length ratio outlier, capitalization mismatch, mis-decoded characters and letters of a foreign script. Checks with severity `off` or `info` are skipped, so length outliers are flagged only when `qa.severity.length` is `warning` or `error`.

The [`leftover` check](#checking-the-output) also flags items: a translation that keeps words of the source language (`Edit Lieferung` for `Lieferung bearbeiten`). It is one exception to the severity rule: it flags at any severity except `off`, also at its default `info`. As a CI gate `leftover` is noisy, so it defaults to `info`; as a review trigger a false positive costs only one review item. Its word list is built before the run from all source values and the existing outputs of the locale, and words that most other target locales of the run keep in the same entry count as names. Set `qa.severity.leftover: 'off'` to keep it out of the review.

The [`inconsistent` check](#inconsistent-translations) is the other exception: a new translation that differs from the majority translation of its source in the existing output is flagged at any severity except `off` (`lexaflow review` sends `inconsistent` at `info` only with `--checks inconsistent`). An unchanged translation that most other target locales keep unchanged too is `info` (see [Unchanged values](#unchanged-values)) and is not flagged; one whose source is translated elsewhere in the locale is flagged with that translation.

Only flagged items go to the review model, regrouped into batches of `batchSize` across the translation batches, each with the reasons it was flagged. The model is told that a flag can be a false positive (an inflected glossary term, a loanword, a name) and to change only what a real flag points to. Corrections pass the same placeholder, literal, plural and length checks as with `review: true`; a correction that fails them is dropped and the first translation stays.

```ts
ai: {
  review: 'flagged',
  glossary: { de: { invoice: 'Rechnung' } },
},
qa: {
  severity: { capitalization: 'off' }, // checks set to 'off' do not flag items for review
},
```

The `qa` section applies: `lengthRatio`, `unchangedAllowlist`, and `severity` set to `'off'` to skip a check. The log reports per locale how many items were flagged and how many review requests were sent, and the usage report after `translate` prints `Review flagged es: 12 of 340 item(s)` (`reviewFlagged` in the result of `engine.translate()`). The `--dry` estimate cannot know the real share, so it assumes that 10 percent of the items are flagged and says so; the `leftover` trigger does not change that assumption.

### Echo rejection

In large batches a model sometimes returns the source text unchanged or reworded in the source language. The verifier rejects such translations:

- Exact echo: the translation equals the source after removing placeholders, tags and linked messages and ignoring case and whitespace. Sources with fewer than 4 letters are never echoes.
- Near echo: at least `ai.echoThreshold` (default `0.8`) of the source words with 4 or more letters appear unchanged in the translation. Only checked for sources with at least 3 such words. `echoThreshold: 1` turns near echoes off.

Allowed: source values listed in `qa.unchangedAllowlist` (compared with the value as written in the source file), glossary terms whose target equals the source term, and target locales in the source language (`de` to `de-AT`).

Echoed items of a batch are requested again in halves, down to single items. Each single item then gets a request of its own with an echo hint: translate the text, unless it is a name, code, unit or loanword that is identical in the target language, and then return it unchanged. If that request returns the source again (`Details`, `Status`, `IBAN`, `E-Mail` or `Diesel` are often the same in the target language), the value is accepted and written. The usage report counts these values per locale (`Accepted echoes es: 3`) and lists their keys below (up to 20 per locale), `engine.translate()` returns them in `acceptedEchoes` and `acceptedEchoIds`, and `lexaflow qa` still reports exact echoes as `unchanged` warnings, so you can check them or add them to `qa.unchangedAllowlist`. An echo that also fails another check (a missing placeholder, for example) is not accepted. Only other verify failures (placeholders, plural forms, length, encoding, script) fail an item and make the run exit with code 3.

With `translation.retries: 0` there is no single-item request: echoed items fail like other verify failures instead of being accepted.

Review corrections pass the same echo check; a correction that repeats the source is dropped.

With `ai.adaptiveBatch` (default `true`), lexaflow lowers the batch size of a locale when its batches keep failing: after 2 batches in a row where more than 20% of the items needed a retry, a split or failed, it halves the batch size for the rest of that locale's run (never below 5, never raised again during the run). The usage report prints a line per locale, for example `Batch size es: 40 -> 20 after batch 2`, and the result of `engine.translate()` has the changes in `batchSizeChanges`. The `--dry` estimate uses the configured `batchSize`.

```ts
ai: { echoThreshold: 0.9 },
qa: { unchangedAllowlist: ['Lexaflow', '{count} PDF'] },
```

### Rate limits, stops, and budgets

The built-in limits are approximate. Current free-tier defaults are 5 RPM and 250,000 TPM for the default Google model, and 60 RPM and 500,000 TPM for Mistral. Paid defaults are 150 RPM and 1,000,000 TPM for Google, and 300 RPM and 2,000,000 TPM for Mistral. Anthropic defaults to 1,000 RPM and 400,000 TPM (roughly usage tier 2; lower tiers get 429 responses with a retry delay, which lexaflow waits for), OpenAI to 500 RPM and 200,000 TPM. Subscription providers have no built-in rate limit; their plan limits apply. Provider 429 responses remain authoritative. Set `ai.rateLimit.rpm`, `tpm`, or `rpd` to use limits from your account.

When a daily quota, persistent rate limit, or budget stops a run, lexaflow writes completed translations and its lock file. It leaves unfinished items pending. Run the same command later to continue. A stopped run exits with code 4. In `--ci` mode it still exits with code 4.

Set `translation.maxCost` or pass `--max-cost <usd>` to cap a run. The CLI flag overrides the config value. The cap always uses provider list price, including on the free tier. If price data is missing, lexaflow stops instead of running without a cap. Subscription runs are the exception, see [Subscription providers](#subscription-providers-experimental). `--dry` compares its offline estimate with the same cap.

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

### vue-i18n pipe plurals

With vue-i18n or nuxt-i18n output, a value like `Crane | Cranes` is a pipe plural. By default (`output.pipePlurals: 'source'`) every translation keeps the number of forms of the source, which matches vue-i18n's default rules: 2 forms are `one | other`, 3 forms are `zero | one | other`.

Apps that set `pluralRules` for languages with more forms use `output.pipePlurals: 'cldr'`. A source with as many forms as the source locale has (2 for English or German) then gets one form per plural category of the target locale. A source with one form more keeps its leading zero form. The model returns these forms as a list keyed by category (`forms: [{ category, text }]`), not as one string with ` | ` between them, and Lexaflow joins them in the locale's category order, so a form cannot land in the wrong place. Each form must be the complete message for its count. A missing, duplicate or unknown category, an empty form or a form with a raw pipe fails verification and is retried, like a piped string in place of the list. Values with `output.pipePlurals: 'source'` and i18next keep the plain string.

The mode assumes the app applies CLDR plural rules (`pluralRules`) to every target locale. A target locale that still runs on vue-i18n's default rule picks the last form for 0, so its forms do not match the categories Lexaflow writes and checks, and `qa` reports `plural-forms` findings about the 0 case. Give that locale the forms its rule actually picks with `output.pluralForms` (for example `pluralForms: { cs: ['zero', 'one', 'other'] }` for three forms under the default rule: 0, 1, everything else), or lower the check with `qa.severity: { 'plural-forms': 'info' }` (or `'off'`).

| Target | 2-form source | 3-form source (`zero \| one \| other`) |
| --- | --- | --- |
| en, de, es, ... | `one \| other` | `zero \| one \| other` |
| cs, sk | `one \| few \| other` | `zero \| one \| few \| other` |
| pl, ru, uk | `one \| few \| many` | `zero \| one \| few \| many` |

The categories are those that the counts 0 to 200 reach, in CLDR order. Categories only used for decimals are left out (`many` in Czech and Slovak, `other` in Polish and Russian), and so is the `many` that Spanish, French, Italian and Portuguese use only for round millions. `output.pluralForms` sets the list per locale instead:

```ts
output: {
  pipePlurals: 'cldr',
  pluralForms: { fr: ['one', 'many', 'other'] },
}
```

Values with structured `$one` / `$few` keys are not affected; they follow `translation.fillPluralForms` (see above).

The app needs matching rules. This one maps each count to its category's form, maps decimals to the last form and handles a leading zero form (`choicesLength` one larger than the number of categories). The decimal mapping is an approximation: grammatically, decimals are `other` in Russian and Polish (closer to the `few` form) and `many` in Czech and Slovak, and neither has its own form here:

```ts
const pipeForms: Record<string, string[]> = {
  cs: ['one', 'few', 'other'],
  sk: ['one', 'few', 'other'],
  pl: ['one', 'few', 'many'],
  ru: ['one', 'few', 'many'],
}

function pipePluralRule(locale: string) {
  const forms = pipeForms[locale]!
  const rules = new Intl.PluralRules(locale)
  return (choice: number, choicesLength: number) => {
    const offset = choicesLength === forms.length + 1 ? 1 : 0
    if (offset === 1 && choice === 0) return 0
    if (!Number.isInteger(choice)) return choicesLength - 1
    const index = forms.indexOf(rules.select(choice))
    return Math.min(offset + (index < 0 ? forms.length - 1 : index), choicesLength - 1)
  }
}

export default defineI18nConfig(() => ({
  pluralRules: Object.fromEntries(Object.keys(pipeForms).map(locale => [locale, pipePluralRule(locale)])),
}))
```

#### Count messages

Whether a translation needs plural forms depends on the target language, not on the source. German `{count} Dateien ausgewählt` has one form, English needs `{count} file selected | {count} files selected`, Czech three forms. With `output.pipePlurals: 'cldr'`, such an entry is a count message: every target gets one form per plural category of its locale, like a source with pipe forms. The model must return the full set; when all forms are equal (Turkish or Japanese wording that does not change with the count), one form is written.

An entry without `$one` / `$other` keys is a count message when one of these holds:

1. The source has two or more pipe forms.
2. The source has one form with a placeholder named in `output.countVariables` (default `['count', 'n']`). vue-i18n picks the form from a named `count` or `n` value. Set your own names, or `[]` to turn this signal off.
3. An existing output value of any target locale has two or more forms and exactly as many as that locale's plural set. A plural written once by hand, in any target locale, marks the key for all locales. All target locales are read, also in a run limited with `--locales`.
4. The lock lists a locale in `count` for this source text (memory of 2 and 3).

```ts
output: {
  pipePlurals: 'cldr',
  countVariables: ['count', 'n', 'total'],
}
```

`qa` (`pipe-plurals`) accepts the full set or one form for a count message whose source has one form, and reports anything else, for example `expected 1 or 3 plural form(s) (one | few | other), got 2`. A value with a stray pipe (two parts in a locale with three forms) does not make the key a count message; it is still reported. A `review` correction may have the full set, or one entry with category `other`, which means one wording for every count and is written as one form. Entries that are not count messages keep the rule that a translation must not contain a raw pipe. `output.pipePlurals: 'source'` and i18next are unchanged.

Not detected: a key without a count placeholder whose code passes a count (`t('files', { count })` with a source like `Dateien ausgewählt`), as long as no locale has plural forms yet. Write the plural once in any target locale (for example the hand-written English) and accept it with `adopt`; the key is then a count message for every locale.

Removing the count from a source: while any locale still has a full plural set for the key, the key stays a count message (signal 3), so its retranslation gets the full set again. For a text without a count the model normally writes equal forms, which are collapsed to one form, so the output looks the same. To turn a key back into a plain message by hand, give every locale one form (edit the output files and `adopt` them, or retranslate) and remove `count` from the key's lock entry.

Upgrading from 0.5.0: values translated before were written with one form. `translate --check` and `--dry` report each count message whose value still has one form in a locale with more plural forms as pending, with a line `N count message(s) need plural forms`, and the next `translate` gives them their forms and records the locale in `count`. This happens once. Adopted values are never retranslated for this; values that already have the full set are recorded in `count` the next time the locale is written. `--keys` limits the run as usual.

#### Decimal plural forms

With `output.pluralDecimals: 'cldr'` (default `'last'`), decimals get their grammatical form too: the categories that only decimals select become forms of their own, in CLDR order. Czech, Slovak, Polish and Russian then have 4 forms (`one | few | many | other`); other languages are unchanged. The verifier and `qa` (`pipe-plurals`) expect the same list, and `output.pluralForms` still overrides it per locale.

`pluralRulesFor(locales)` from `@bosdev/lexaflow-library/plural-rules` (no Node.js imports, safe in app code) returns vue-i18n `pluralRules` whose index matches these forms for integers and decimals, including a leading zero form. Use it only together with `pluralDecimals: 'cldr'`; with the default `'last'` the messages have one form less, and the rules would pick the wrong one:

```ts
// lexaflow.config.ts
output: { pipePlurals: 'cldr', pluralDecimals: 'cldr' }

// i18n.config.ts
import { pluralRulesFor } from '@bosdev/lexaflow-library/plural-rules'

export default defineI18nConfig(() => ({
  pluralRules: pluralRulesFor(['cs', 'pl', 'ru', 'sk']),
}))
```

For Polish, `{count} plik | {count} pliki | {count} plików | {count} pliku` then picks `pliki` for 2, `plików` for 5 and `pliku` for 1.5. Pass the same `output.pluralForms` as the second argument when you override forms.

Switching an existing project to `'cldr'` does not change source hashes, so existing translations are not retranslated on their own. Rerun the pipe plurals after the switch, for example `lexaflow translate --locales cs,pl,ru,sk --force --keys '<plural keys>'` (`--force` keeps hand edits accepted with `adopt`; add `--include-adopted` to redo those too).

With vue-i18n syntax protection, literals such as `{'@'}` and linked messages such as `@:common.date-format` are sent as protected tokens. Braces and `@` in plain text (`info@example.com`) are written as literals (`info{'@'}example.com`), so the vue-i18n compiler renders them as written. A translation that adds a literal of its own (for example `{'{'}count{'}'}`) fails the check and is retried.

## Checking the output

`qa` compares every output value with its source, offline. It reads only the source and output files and needs no provider or API key, so it runs in CI next to `translate --check`.

```sh
pnpm exec lexaflow qa
pnpm exec lexaflow qa --locales es,fr --keys 'orders.*'
pnpm exec lexaflow qa --json > qa.json
pnpm exec lexaflow qa --all
pnpm exec lexaflow qa --write-baseline qa-baseline.txt
pnpm exec lexaflow qa --baseline qa-baseline.txt
pnpm exec lexaflow qa --since origin/main
```

| Check | Default | Finds |
| --- | --- | --- |
| `placeholders` | error | A placeholder, linked message (`@:key`) or HTML tag of the source is missing in the output, or the output has one the source does not |
| `literal` | error | vue-i18n and nuxt-i18n: a literal such as `{'|'}` that is not in the source (escapes the emitter writes for braces and `@` in plain text, `{'{'}` and `{'@'}`, are fine), or a source literal that is missing |
| `pipe-plurals` | error | vue-i18n and nuxt-i18n: the number of `|` forms differs from the expected count for `output.pipePlurals` (`'source'`: the source count; `'cldr'`: the target locale's categories; a [count message](#count-messages) with a one-form source: the categories or one form) |
| `plural-forms` | warning | vue-i18n and nuxt-i18n, a value with two or more `|` forms: a form has fewer sentences than another form, its text is shorter than `qa.pluralForms.minLengthRatio` (default 0.4) of the longest form, or its placeholders differ from the other forms. A form whose category matches exactly one integer (`one` in English or Czech, a leading `zero`, `two` in Arabic; not `one` in Russian, which also covers 21) may leave out the count and be short. Checked only when the number of forms is right. Differences the source's own forms show (a pipe between two alternative texts, a dash as the zero form) are not reported. With `'cldr'`, a locale whose app uses vue-i18n's default rule gets findings about the 0 case, see [vue-i18n pipe plurals](#vue-i18n-pipe-plurals) |
| `max-length` | error | The output is longer than the source's `$maxLength` |
| `empty` | error | The output is empty |
| `glossary` | warning | A source value contains an `ai.glossary` term for the locale, but the output does not contain its translation. Case-insensitive, whole words; each word of the translation may end differently, with limits per language group of the target locale. By default, words of five or more letters may lose up to two final letters (the stem keeps at least four), and any word may then carry up to three more letters. German (de) keeps the whole word and takes only case and plural endings (`-e`, `-en`, `-n`, `-s`, `-es`, `-er`, `-ern`, `-nen`, `-ns`, `-ens`), so `Kerbe` matches `Kerben` but not `Kerbung` or `Kerbholz`. Slavic languages (cs, sk, pl, ru, uk, bg, hr, sr, sl) may carry up to four more letters and drop a vowel before the final consonant (`hrnek` matches `hrnku`, `pytel` matches `pytle`; `kočka` does not match `kočár`). Agglutinative languages (tr, fi, hu, et) may carry up to eight more letters (`kitaplık` matches `kitaplıktan`). Words of three letters or fewer take up to three more letters in every language except German (`fox` matches `foxes`). So plurals and case endings count (`manzana` matches `Manzanas`, `mesa redonda` matches `mesas redondas`, `chata` matches `chatě`, `лодка` matches `лодки`). Changes inside the stem, such as `pes` to `psa`, are still reported |
| `unchanged` | warning | The output equals the source, for values with at least four letters. Ranked by evidence, see [Unchanged values](#unchanged-values) |
| `length` | info | Output to source length ratio outside 0.3 to 3, for sources of 10 or more characters |
| `capitalization` | warning | The output starts with an upper case letter where the source starts lower case, or the other way round. Values that start with a placeholder, an abbreviation (`ABC`, `XL`) or a code with a digit (`X200`), and scripts without case are skipped |
| `leftover` | info | The output still contains words of the source language, see [Source-language leftovers](#source-language-leftovers) |
| `inconsistent` | info | The same source text has a majority translation in the locale and this value differs from it, see [Inconsistent translations](#inconsistent-translations) |
| `encoding` | warning | Mis-decoded text: C1 control characters (U+0080 to U+009F), the replacement character U+FFFD, or 2 to 4 adjacent characters that, written back with a single-byte code page (Windows-1252, Windows-1250, ISO-8859-2, Windows-1251, Windows-1253, ISO-8859-7), are the UTF-8 bytes of one letter or typographic punctuation mark (`Ã¶` for `ö`, `ĂŠ` for `é`, `Γ©` for `é`, `â€™` for `’`, `Р¶СѓРє` for `жук`). The letter must be a Latin letter or a letter of the target language's alphabet. Cyrillic and Greek words contain such pairs by chance (Ukrainian `Рік`: `Рі` is `г` read as Windows-1251), so a pair of the locale's own code page counts only after a lower-case letter (`приРІет`) or next to another pair, in both cases only when led like a mis-decoded letter (`Р` or `С` in Cyrillic, `Ξ` or `Ο` in Greek; a unit such as `кВ` before `»` is not flagged), with three or more characters, or, in Cyrillic, when the value has two pairs led by `Р` or `С` whose second character is not a letter of the alphabet, a no-break space, a soft hyphen or `®` `™` `©`, one of them not a quote or dash; `«СССР»`, `Рівень` and `ПРІОРИТЕТ` are not flagged. Romanian `Ă` before closing punctuation (`…`, `’`, `”`, `»`) is a letter, and in `ro` a sequence led by `Ă` (before a no-break space, a soft hyphen or a cedilla `ş`) counts only after a lower-case letter. Not reported when the source has a mis-decoded sequence too. Not found: text that lost bytes on the way (a single stray `È` or `Ä` left inside a word), since there is nothing to write back, and in Cyrillic and Greek locales a single garbled letter at the start of a word (also in an all-caps word), which looks like a real word. Rare correct all-caps words are reported (for example a Ukrainian caps word with the `РІ` pair twice in a row, or one ending in `-РІС` glued to a dash); they are not rejected when written, and can be confirmed with `lexaflow review` |
| `script` | warning | Letters of a script the target locale does not use, by the locale's script (`Intl.Locale` maximized: `ja` is Han, Hiragana and Katakana, `ko` is Hangul and Han, `zh` is Han; Latin letters are allowed everywhere), such as `保存` in a Czech value or a Cyrillic `а` in `cаfé`; and words that mix Latin and Cyrillic letters (`Пpивет` with a Latin `p`). Placeholders and literals are skipped, and a word that the source contains or that is a `qa.script.allow` entry is not reported. A Latin `x` between Cyrillic dimension letters (`ЛxМxН`) is reported; add such words to `qa.script.allow`. The script comes from the locale code, so a locale whose app uses another script than the default (`uz`, which defaults to Latin; plain `sr` in an app written in Latin; `zh-TW` text with Bopomofo) or a Greek letter as a unit sign is reported, and rejected when written, until the locale code has the script subtag (`sr-Latn`, `uz-Cyrl`) or `qa.script.allow` has the letters |

Severities are `error`, `warning` and `info`. `info` findings are listed but never fail a run.

Values that have no output yet are counted but not checked (`status` reports them), and `$raw` values are skipped. The text output starts with a summary of finding counts per locale and check, then lists at most 20 findings per check (`--limit <n>` changes the number, `--all` lists every finding):

```text
        placeholders  glossary  capitalization  length
es                 1        14               3      41
fr                 0         9               2      37
Total              1        23               5      78

placeholders (error, 1)
  [es] admin::orders.greeting: placeholder {name} missing
    source: Hallo {name}
    target: Hola
glossary (warning, 23)
  ...
  ... 3 more (--all lists them)
QA: 1840 value(s) checked, 0 without output, 1 error(s), 28 warning(s), 78 info
```

With `leftover` findings, the summary is followed by the ten most frequent leftover words. Inflected forms count as one word (`Lieferung` and `Lieferungen`), shown as first seen:

```text
Most frequent leftover words (add a glossary term or a qa.leftover.ignore entry):
  word       findings  locales
  Lieferung        31  es, fr, it
  Gabel             9  fr
```

One word behind many findings is usually a missing glossary term: add it to `ai.glossary` so the next translation uses it (and `lexaflow review` can repair the existing values), or to `qa.leftover.ignore` when the word is correct in those languages. With `--baseline`, the list counts only new findings.

`--json` prints `{ findings, checked, missing, errors, warnings, infos, reviewed, leftoverWords }` with every finding; each finding has `locale`, `namespace`, `key`, `id` (with plural form and variant), `check`, `severity`, `message`, `source` and `target`, `leftover` findings also have `words`, and findings accepted by review have `reviewed: true`. `leftoverWords` lists every word as `{ word, findings, locales }`, sorted like the text list. For example, rerun the keys with glossary warnings:

```sh
pnpm exec lexaflow qa --locales es --json | jq -r '[.findings[] | select(.check == "glossary") | .key] | unique | join(",")'
```

The command exits with 1 when there are errors and 0 when there are only warnings.

Findings that `lexaflow review` already accepted (see [Review memory](#review-memory)) are hidden: they are not listed, not counted in `errors`, `warnings` and `infos`, and never fail `--baseline` or `--since`. The text output ends with `N finding(s) accepted by review (show with --include-reviewed)`; `--include-reviewed` lists them again. This applies only to warnings and infos of the reviewed checks (`glossary`, `unchanged`, `length`, `capitalization`, `encoding`, `script`, `leftover`, `inconsistent`, `plural-forms`) whose check the reviewer accepted for the current value, with an unchanged source. Errors are never hidden. `--json` always contains them, with `reviewed: true`, and counts them in `reviewed`.

A baseline lets CI fail only on new findings. `--write-baseline <file>` writes one line per finding (locale, check, a hash of the output value and the entry id, tab separated, sorted), so the file diffs well in git. `--baseline <file>` then hides the known findings and exits with 1 when a new error or warning appears. A changed output value counts as new. Write the baseline again after you fixed or accepted findings. `--write-baseline` writes the file before any comparison and always exits with 0; together with `--baseline` on the same file, every finding is therefore known. With `--json` and `--baseline`, the output has an extra `newFindings` array next to the full `findings`.

`--since <git-ref>` gates on changed values without a baseline file. For every output file of the checked locales, `qa` reads the file as it was at the ref (`git show <ref>:<path>`) and keeps only findings whose value is new or differs from the value at the ref. A key that did not exist at the ref, or an output file that did not exist, counts as changed. All checks still run on every value (the `leftover` word set needs them); only the list and the exit code are filtered. As with `--baseline`, the command exits with 1 when a kept finding is an error or a warning, and the summary says how many older findings are not shown. `--json` adds `since` and `newFindings`. An error on a value that did not change is not reported, so run plain `qa` too for the full error gate.

`--since` exits with 2 outside a git repository, for an unknown ref, and together with `--baseline` or `--write-baseline`. CI checkouts are often shallow and have only the current commit; fetch the ref first (`git fetch origin main`, or `fetch-depth: 0` in `actions/checkout`).

```yaml
- uses: actions/checkout@v4
  with:
    fetch-depth: 0
- run: pnpm exec lexaflow qa # errors on every value
- run: pnpm exec lexaflow qa --since origin/main # errors and warnings on changed values
```

`unchangedAllowlist` entries are compared with the source value as written in the source file, also in the flagged review pass, so entries with placeholders such as `{count} PDF` work.

Tune the checks in the config:

```ts
qa: {
  lengthRatio: { min: 0.2, max: 4 },
  unchangedAllowlist: ['OK', 'Lexaflow'],
  severity: { capitalization: 'off', glossary: 'error', length: 'warning' },
  leftover: { minLength: 6, ignore: ['Palettenwagen'] },
  unchanged: { internationalShare: 0.5 },
  inconsistent: { minOccurrences: 3 },
  pluralForms: { minLengthRatio: 0.4 },
  script: { allow: { '*': ['Ω'], ru: ['ЛxМxН'] } },
},
```

`script.allow` holds words and letters: a word that equals an entry is not reported, and a letter of a foreign script that occurs in any entry is allowed, so `'α'` allows the Greek letter alone and in words.

`unchangedAllowlist`, `leftover.ignore` and `script.allow` take a plain list for every target locale, or a map with `'*'` for every locale plus lists per target locale. A value that stays the same in some languages but must be translated in others goes under those locales only:

```ts
qa: {
  unchangedAllowlist: {
    '*': ['IBAN', 'E-Mail'],
    pl: ['Kran'],
    cs: ['Kran'],
  },
  leftover: { ignore: { '*': ['Gabelstapler'], fr: ['Kran'] } },
},
```

A target locale gets the `'*'` entries plus its own. Keys that are not target locales are ignored. The echo check in `translate`, the flagged review pass, and the `unchanged` and `leftover` checks of `qa` all use the same list for the locale.

### Source-language leftovers

`leftover` finds outputs that are partly untranslated: `Modifier la Lieferung` for `Lieferung bearbeiten`. It needs no word list. For each target locale it builds the set of source-language words from all source values of the project:

- Words with at least `qa.leftover.minLength` letters (default 5), split on anything that is not a letter, including `_`, digits and camelCase (`Uebersicht_Auftraege` and `uebersichtAuftraege` are two words each). URLs, e-mail addresses, paths and file names are removed first.
- Lower case; `ä`, `ö`, `ü`, `ß` and `ae`, `oe`, `ue`, `ss` count as the same letters (`Übersicht` matches `Uebersicht`).
- For German sources, the endings `-en`, `-er`, `-es`, `-e`, `-n` and `-s` are stripped (stem of at least 4 letters), so `Lieferungen` matches `Lieferung`. English sources strip `-es` and `-s`.
- Left out: words that the locale's outputs use where their source does not have them (homographs and words of the target language, such as `Maximal` in French or `Status` in Turkish), words of `qa.unchangedAllowlist` entries, glossary terms whose translation equals the term, and `qa.leftover.ignore`. A term that the outputs keep every time it occurs in the source is still reported.

An output is reported when it keeps a word of its own source with the same case (a capitalized source noun that appears lower case in the output is usually a word of the target language). With two or more other target locales, a word that at least half of them keep for the same entry counts as a name or an international word and is not reported. This also hides a real leftover: a source term that most locales keep untranslated for the same entry is treated as a name.

The check is a hint, not a proof, so its default severity is `info`: names that are translated in some locales and kept in others show up too. Add them to `qa.leftover.ignore` or the glossary, or raise the check with `qa.severity.leftover: 'warning'` once the list is clean. An output that equals its source is reported as `unchanged`, not as `leftover`.

The word set always comes from every entry of the locale, also with `--keys`, so a baseline written with or without `--keys` holds the same `leftover` findings for the same keys. Adding or changing other entries can still add or remove `leftover` findings for unchanged values, because the set changes.

On 100,000 values the whole `qa` run, including this check, takes about 3 seconds.

### Unchanged values

Most unchanged values are words that are the same in both languages (`Status`, `Dashboard`, `Login`). The few that were really left untranslated hide among them, so `unchanged` looks for evidence:

- Same locale: when other values with the same source text are translated in this locale (one translation that is not the source, used by at least two values), the finding stays a warning and names that translation: `same as the source; the same source is translated as "Übersicht" in 5 other values`. This one wins over the next.
- Other locales: when at least half of the other target locales with a value for the entry keep it unchanged too, and there are at least three of them, the value is probably an international word. The finding becomes `info`: `same as the source (also in 8 of 9 other locales)`. `qa.unchanged.internationalShare` sets the share (default 0.5); `1` turns this off. Target locales in the source language do not count.
- Otherwise the finding is as before, with the severity of `qa.severity.unchanged`.

`qa.unchangedAllowlist` still wins over both, and `qa.severity.unchanged: 'off'` turns the check off. The other-locale evidence reads the output files of all target locales, also when `leftover` is off. The text summary counts the `info` findings in the info total; `--json` has the same fields, only severity and message change.

### Inconsistent translations

`inconsistent` finds values whose translation differs from the one most other values of the same source text use in the locale. Values are grouped by source text (without placeholders); entries with a different `$context`, plural form or context variant are separate groups, because a different context can need a different translation. Translations count as equal when they differ only in case, spacing or trailing punctuation.

The most frequent translation of a group is the reference when it occurs at least `qa.inconsistent.minOccurrences` times (default 3) and at least twice as often as the variant. Each variant then gets `same source is translated as "Änderungen speichern" in 4 other values`; the reference values and groups without a clear majority get nothing. A variant can be right (gender agreement, a word with two meanings), so the check defaults to `info`. Send the findings to the review model to align the variants or keep the justified ones:

```sh
pnpm exec lexaflow review --checks inconsistent --dry
pnpm exec lexaflow review --checks inconsistent --locales es
```

The flagged review pass in `translate` also flags a new translation that differs from the majority translation of its source in the existing output.

### Working through qa findings

1. Errors (`placeholders`, `literal`, `pipe-plurals`, `max-length`, `empty`): fix them with `translate --force --keys <pattern>`.
2. `unchanged` warnings: likely untranslated values. Add real names and codes to `qa.unchangedAllowlist`, then check the cost with `lexaflow review --checks unchanged --min-severity warning --dry` and run it without `--dry`. `--min-severity warning` leaves out the international words (`info`).
3. `leftover`: add missing glossary terms or `qa.leftover.ignore` entries (see the word list after the summary), then `lexaflow review --checks leftover`.
4. `glossary`: `lexaflow review --checks glossary` inserts the terms.
5. `inconsistent`: `lexaflow review --checks inconsistent`; add a glossary term when two domain words compete.

The [review memory](#review-memory) keeps findings the reviewer accepted out of later runs and out of `qa`.

## Repairing flagged values

`review` repairs values that are already in the output files. It runs the `qa` checks, sends the values with a finding to the review model together with the findings, and writes back only corrections that pass verification. Values without a finding are never sent, and nothing is translated again.

```sh
pnpm exec lexaflow review --dry
pnpm exec lexaflow review --locales es,fr --max-cost 0.50
pnpm exec lexaflow review --checks glossary,leftover --keys 'orders.*'
pnpm exec lexaflow review --baseline qa-baseline.txt --json
```

| Option | Meaning |
| --- | --- |
| `--locales <list>` | Target locales (default: all) |
| `--keys <pattern>` | Key glob |
| `--checks <list>` | Only findings of these checks (default: all reviewed checks, see below) |
| `--baseline <file>` | Skip findings in a `qa --write-baseline` file |
| `--dry` | Count the values per locale and estimate the cost; send nothing, write nothing |
| `--max-cost <usd>` | Cost cap; `translation.maxCost` applies without it |
| `--recheck` | Ignore the [review memory](#review-memory) and send values an earlier review accepted |
| `--min-severity <info\|warning>` | Lowest severity to send (default `info`: named checks and `leftover` from `info`, the others from `warning`); `warning` sends only warnings and errors |
| `--json` | Print the result as JSON: the counts below per locale, usage or estimate, and `correctedIds` per locale |
| `--non-interactive` | Accepted for scripts; `review` never prompts |

What is sent:

- Findings of `glossary`, `unchanged`, `length`, `capitalization`, `encoding`, `script`, `inconsistent` and `plural-forms` with severity `warning` or `error`, and `leftover` findings at any severity except `off` (as in the [flagged review pass](#reviewing-only-flagged-items)).
- `info` findings of the other checks only when the check is named with `--checks`: `--checks inconsistent` sends the `inconsistent` findings at their default `info`, `--checks unchanged` also sends values that most other locales keep unchanged (international words), and `--checks length` sends `length` findings at their default `info`. A default run stays focused on likely errors; raise `qa.severity.inconsistent` to `warning` to include `inconsistent` in every run.
- `--min-severity warning` sends only findings of severity `warning` or `error`, also for named checks and for `leftover`. `review --checks unchanged --min-severity warning` reviews the likely untranslated values without the international words.
- Values with a `placeholders`, `literal` or `pipe-plurals` finding are never sent: review cannot repair them safely. Rerun them with `translate --force --keys`. They are counted as `structural`, as are values whose placeholders do not match the source.
- Never values of a [hand-written locale](#hand-written-locales); they are counted as `handWritten`.
- Only values that are up to date: the lock has the entry with the current source and the hash of the value in the file. Pending values (new or changed source) and drifted values (the file differs from the lock) are skipped and counted, because `translate` translates them again anyway. Hand edits accepted with `adopt` are skipped and counted too, as with `translate --force`.

The review model gets the flagged review prompt whatever `ai.review` is set to: a flag can be a false positive, and only what a real flag points to may change. Values with the same source and context but different existing translations are reviewed as separate items. A correction must keep every placeholder, literal, linked message and plural form and must not repeat the source; otherwise it is dropped and the old value stays. Placeholders keep their place also when the existing value orders them differently from the source.

A correction is written to the output file, and the lock gets the hash of the new value, so `translate --check` stays at 0 pending and the next `translate` does not translate the value again. Files without a correction are not written.

The report lists per locale the values with findings, reviewed, corrected, unchanged, dropped corrections and failed values, and the skipped counts (`adopted`, `pending`, `drifted`, `structural`, and `reviewed` for values the [review memory](#review-memory) skips), followed by the usage table. `engine.review()` and `--json` return the same fields, plus `toReview` (values left after the skips) and `notSent` (values of `toReview` not sent because the run stopped). `reviewed` counts only values that were sent: it is 0 with `--dry`, after a stop before sending, and for locales a stop never reached.

### Review memory

The lock remembers what the reviewer accepted, so a second `review` run does not send the same values again. Per locale, the lock entry stores a hash of the value and the checks the reviewer accepted for it (`reviewed`). A value the reviewer left unchanged gets the checks of the flags it was sent with. A corrected value gets the checks that still find something in the corrected text. Values whose correction was dropped, values in a failed request and values not sent get no entry. A later review of the same value adds its checks, so `review --checks unchanged` followed by `review --checks glossary` accepts both; a review of a changed value replaces the entry. With `--baseline`, only the checks that were sent are accepted.

The next `review` skips a value when the reviewer already accepted every selected check for the current value, and counts it as `skipped.reviewed`. Otherwise it sends only the flags of the checks that are not accepted yet. A hand edit, a new finding of another check (for example after a glossary change or a stricter `qa.severity`), a changed source or a different new translation makes the value eligible again. `--recheck` ignores the memory and sends every flag, and a dry run reads it but writes nothing.

The flagged review in `translate` (`review: 'flagged'`) uses the same memory: it does not send flags the reviewer already accepted for the new translation, and it writes what the reviewer confirms or corrects. So a value it flagged and confirmed does not fail `qa --since` afterwards. `qa` hides warnings the reviewer accepted, see [Checking the output](#checking-the-output).

Delete the `reviewed` field of an entry, or run `review --recheck`, to have values judged again.

When to use which:

- `review` for values that `qa` flags: a glossary term, a word left in the source language, wrong capitalization. Good values stay byte-identical.
- `translate --force --keys <pattern>` for structural problems (placeholders, plural forms) or when you want new translations of a whole area. It translates from scratch and rewords values that were fine.

Cost: one review request per `batchSize` reviewed values with the review model (`ai.reviewModel`, else `ai.model`). Only reviewed values are paid. `--dry` reports the exact number of values a run would send (`toReview`); the cost is an estimate from the real payload. A stronger review model costs more per value but sends far fewer values than a forced retranslation. The run stops before sending when the estimate exceeds the cap (exit code 4); a cap reached during the run keeps the corrections written so far. Only the `ai` adapter can review; with `deepl` the command exits with code 2.

## Namespaces and file layout

Each source file is one namespace. Entry ids in the lock carry the namespace (`shop::cart.title::::`), so one lock file serves all namespaces of a config.

By default the namespace is the file basename (`locales/source/common.json` is `common`), and `output.namespaceMode` picks one of two output layouts:

| `namespaceMode` | Output path pattern |
| --- | --- |
| `merge` (default) | `{outputDir}/{locale}.json`, all namespaces in one file per locale |
| `separate` | `{outputDir}/{locale}/{namespace}.json` |

`output.path` sets the pattern directly and overrides `namespaceMode`. Placeholders: `{outputDir}`, `{namespace}`, `{locale}` (required). A path segment that is only placeholders and comes out empty is dropped, so the root namespace (empty name) of `{outputDir}/{namespace}/{locale}.json` is written to `{outputDir}/{locale}.json`.

For one folder per namespace, also name namespaces by folder with `source.path` (placeholders `{namespace}` and `{locale}`, the source locale). The pattern is relative to the working directory, like `sourceFiles`. `{namespace}` matches exactly one path segment; nested folders such as `admin/users` are not supported. A file directly in the folder is the root namespace:

```ts
export default defineConfig({
  sourceLocale: 'de',
  targetLocales: ['en', 'fr'],
  sourceFiles: ['i18n/source/**/de.json5'],
  source: { path: 'i18n/source/{namespace}/{locale}.json5' },
  outputDir: 'i18n/locales',
  output: { path: '{outputDir}/{namespace}/{locale}.json' },
  // ...
})
```

```
i18n/source/de.json5         ->  i18n/locales/en.json         (root namespace)
i18n/source/admin/de.json5   ->  i18n/locales/admin/en.json
i18n/source/shop/de.json5    ->  i18n/locales/shop/en.json
```

All namespaces go through one run: one request set per locale, one usage summary, and `--max-cost` applies to the total. `sourceFiles` still selects the files; a selected file that does not match `source.path` is an error, and so are two files with the same namespace (for example several `de.json5` without `source.path`). When several namespaces share one output file (`merge`), their keys are written together; `validation.crossFileCollisions` warns about keys defined in more than one of them.

### Moving from one config per namespace

Before `output.path`, a layout like the one above needed one config and one lock file per folder, and every namespace was named after the file (`de`). In a single config the ids change (`de::save` becomes `::save`, `shop::cart`). Two ways to carry the old locks over:

- `lexaflow lock merge <old lock>=<namespace> ...` copies each old lock into the new one and renames the namespace of its entries. Source hashes, translation hashes and adopted hand edits are kept, so a changed source is still retranslated and `--force` still keeps hand edits. Use an empty namespace for the root (`main.lock.json=`). Each old lock should hold one namespace: all its entries get the namespace given for it, so entries from different namespaces in one lock would end up under the same one. Entries already in the new lock are kept and reported as conflicts. `--dry` prints the counts only.

  ```sh
  pnpm exec lexaflow lock merge i18n/main.lock.json= i18n/admin.lock.json=admin i18n/shop.lock.json=shop
  ```

- `lexaflow adopt --locales ...` accepts the current output as a baseline instead. Nothing is marked as a hand edit, and a value whose source changed since its last translation is accepted as up to date.

Delete the old configs and locks afterwards.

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

lexaflow sends source strings and prompt context to the selected provider. API keys are not logged. With `claude-code` or `codex`, the content goes to Anthropic or OpenAI under your own subscription's terms; see [Subscription providers](#subscription-providers-experimental). Google may use content submitted through the Gemini free tier to improve its products. Use a paid tier key for confidential strings and set `tier: 'paid'` so rate limits and billed-cost reports match it.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Success |
| 1 | `qa` found errors; CI error result (translation failures use code 3) |
| 2 | Invalid config, unset environment reference, invalid `--max-cost`, no or unknown AI provider, missing API key, or a subscription setup error (`AI_SDK_MISSING`, `AI_CLI_MISSING`, `AI_NOT_LOGGED_IN`) |
| 3 | Translation or command failed; `--check` with pending translations; `review` requests that failed |
| 4 | Run stopped by quota, plan limit, or budget, including an estimate over budget or missing price data with a cap |
| 130 | Provider picker cancelled |
