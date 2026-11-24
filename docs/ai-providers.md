# AI providers

This page covers the `ai` adapter: providers, how a provider is chosen, settings, estimates, budgets, prompt caching and Message Batches.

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

For Anthropic, put the key in `.env`:

```dotenv
ANTHROPIC_API_KEY=your-key
```

Then use this config:

```ts
import { defineConfig } from '@bosdev/lexaflow-library'

export default defineConfig({
  sourceLocale: 'de',
  targetLocales: ['en', 'fr'],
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

Run `pnpm exec lexaflow translate --dry` to inspect the request, token, and list-price estimate without an API call or file write. Then run `pnpm exec lexaflow translate`.

`adapter` defaults to `'ai'` when the config has an `ai` section and no `deepl` section; otherwise it defaults to `'deepl'`.

The estimate counts tokens offline with the `o200k_base` encoding, adds the JSON the model returns around each item, and prices every request on its own, so a long-prompt price tier only applies when a single request exceeds it. For Anthropic it scales the counts to Claude's tokenizer and adds what the API adds per request, see [How the Anthropic estimate is calibrated](#how-the-anthropic-estimate-is-calibrated). It also adds collected retries for 1 percent of the items. It is an approximation. The usage summary after a run shows available measurements and marks missing measurements as unknown.

The other API providers work the same way. Set the provider's variable from the table and change `provider` and `apiKey`, for example `provider: 'openai'` with `apiKey: '$OPENAI_API_KEY'`. If you leave `apiKey` out, lexaflow reads the provider's variable from the environment.

Environment references must match `$NAME`. An unset provider-key reference is a config error when eligible live work resolves that provider. Offline commands and no-work runs need no key. Use `$$NAME` when the literal value must be `$NAME`.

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

The flat shape is also valid. `ai: { provider: 'google', model: 'gemini-3.6-flash', apiKey: '$GOOGLE_AI_TOKEN', tier: 'free' }` is the same as `providers.google = { model, apiKey, tier }` with `google` selected.

The Nuxt module and `createEngine` read `ai.providers` and the provider's key variable the same way. They never show the picker, so set `ai.provider` or `LEXAFLOW_AI_PROVIDER`.

### Choosing a provider

lexaflow takes the first of these that is set:

1. `--ai-provider <name>` on the command line
2. The `LEXAFLOW_AI_PROVIDER` environment variable
3. `ai.provider` in a local config, `lexaflow.config.local.*` (`.json`, `.jsonc`, `.json5`, `.yaml`, `.yml`, `.toml`, `.ts`, `.mts`, `.cts`, `.js`, `.mjs`, or `.cjs`; the picker writes `.json`)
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

Switching providers does not retranslate existing strings. Freshness tracks source/render input, not provider choice or guidance policy.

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

Subscription runners require POSIX process groups on Linux or macOS; on Windows they fail at start. Codex requires file-backed Codex authentication; keyring-only logins are unsupported and fail authentication rather than falling back to API access. For a keyring-only setup, configure the vendor option `cli_auth_credentials_store = "file"` and sign in explicitly with `codex login` before rerunning Lexaflow. Lexaflow never extracts keyring credentials or runs login automatically. The subscription service needs network access. How lexaflow isolates the vendor processes is described in [Development](development.md#subscription-provider-isolation).

Subscription runs send at most two requests at a time. The usage report shows `tier: subscription` and incremental cost of $0 independently from the API list-price equivalent. The equivalent uses an independently reported list price or sufficient token measurements and model pricing data; otherwise it is unknown. `--max-cost` and `translation.maxCost` still apply to the estimated list price when lexaflow has a price for the model. Without a price, lexaflow warns once and runs without the cap. Codex adds a fixed overhead of about 12,000 input tokens to every estimated request, so `codex` uses batches of 80 items by default. When the plan's usage limit is reached, the run stops like a quota stop: completed translations are saved and the command exits with code 4.

### AI settings

| Field | Default | Purpose |
| --- | --- | --- |
| `provider` | none | `google`, `mistral`, `anthropic`, `openai`, `claude-code`, or `codex`. Optional; see [Choosing a provider](#choosing-a-provider) |
| `providers` | none | Settings per provider; see [Settings per provider](#settings-per-provider) |
| `model` | provider default | See the provider table |
| `apiKey` | provider variable | Key value or an environment reference. Falls back to the provider's environment variable. Not used by subscription providers |
| `tier` | provider default | `free` or `paid`; selects rate-limit defaults and billed-cost reporting. Defaults to `free` for Google and Mistral and `paid` for Anthropic and OpenAI. Subscription runs always report `subscription` |
| `reasoning` | `none` | Translation reasoning: `provider-default`, `none`, `minimal`, `low`, `medium`, or `high` |
| `review` | `true` | Second pass that returns corrections only: `true` reviews every batch, `'flagged'` only the items the [qa checks](qa-checks.md#checking-the-output) flag, `false` none |
| `reviewMeaning` | `false` | Enable experimental [meaning checks](review.md#meaning-conflicts-during-translation) during AI review. They can add provider requests and leave a group pending. |
| `reviewModel` | translation model | Optional separate model for review |
| `reviewReasoning` | `low` | Review reasoning, with the same choices as `reasoning` |
| `temperature` | `0.2` | Generation temperature from 0 to 1. Not sent to models that reject it (Claude 5 models, Claude Opus 4.7 and 4.8, OpenAI o-series, GPT-5 and GPT-6) or to subscription providers |
| `formality` | `prefer_more` | `default`, `more`, `less`, `prefer_more`, or `prefer_less` |
| `formalityPerLocale` | `{}` | Formality override by target locale |
| `glossary` | `{}` | Source-to-target term map by target locale |
| `termNotes` | `{}` | Source term to a note on its meaning in this product (at most 200 characters), optionally with further source forms. See [Term notes](glossary-and-notes.md#term-notes) |
| `customInstructions` | `[]` | Product or style instructions added to the prompt; a list for every locale, or a map with `'*'` plus lists per target locale |
| `includeKeyContext` | `true` | Sends the translation key path as context |
| `batchSize` | `40` (`80` for `codex`) | Items per request, from 1 to 100 |
| `adaptiveBatch` | `true` | Halves the batch size of a locale while batches keep failing verification, down to 5. See [Echo rejection](#echo-rejection) |
| `promptCache` | `true` | Anthropic only: marks the repeated part of each request for prompt caching. See [Cost and prompt caching](#cost-and-prompt-caching) |
| `batch` | `false` | Anthropic only: sends the first pass as a Message Batch at half price; results take minutes to hours. See [Message Batches](#message-batches-anthropic) |
| `echoThreshold` | `0.8` | Rejects a translation that keeps this share of the source words unchanged, from 0 to 1; `1` turns near echoes off. See [Echo rejection](#echo-rejection) |
| `rateLimit` | provider and tier defaults | Optional `rpm`, `tpm`, and `rpd` limits |
| `requestTimeoutMs` | 120,000 (translation), 300,000 (review), 900,000 (subscription providers) | Timeout of one request in milliseconds, from 1,000 to 3,600,000. Subscription providers retry a timed-out request at most once |
| `calibration` | `true` | Corrects the estimate from earlier runs; `false` turns it off. See [Estimate range](#estimate-range) |
| `reviewFlaggedShare` | `0.02` | Share of items, from 0 to 1, that the `--dry` estimate assumes are flagged with `review: 'flagged'`. See [Reviewing only flagged items](review.md#reviewing-only-flagged-items) |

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
  promptCache: true,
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

Besides placeholders, literals, plural forms and length, a fresh translation fails its checks when it has a certain `encoding` finding or a letter of a script the target locale does not use that is neither in the source nor in a `qa.script.allow` entry (a word that mixes Latin and Cyrillic letters is only reported by `qa`). An `encoding` finding is certain when it comes from a code page of another script, is a control character or U+FFFD, covers three or more bytes, or is a chain of three or more adjacent pairs of the locale's own code page (`Р”Р°Р№`). Shorter own-script findings (one pair after a lower-case letter, two adjacent pairs, the two-pair rule) are reported by `qa` but not rejected, because rare real words have the same shape. It is retried with the problem named; a review correction with such characters is dropped. Setting `qa.severity.encoding` or `qa.severity.script` to `'off'` turns the rejection off too. Hand-written locales are not changed by this: only their missing and valid stale still-matching values are translated, and those are checked like any other translation.

With `failureMode: 'continue'`, a value that fails its checks after all retries keeps its previous output and lock entry; a new key stays out of the output. Both are reported and the run exits with 1.

`gemini-3.6-flash` is the Google default. Use `gemini-3.7-flash` for a quality upgrade. `mistral-small-latest` is the Mistral default. Use `mistral-medium-latest` for a quality upgrade.

The translation pass requests no reasoning by default. A model can raise this to its supported minimum. Claude Code has no "none" level, so `claude-code` maps `none`, `minimal` and `low` to its lowest effort, and `codex` maps `none` to `minimal`. The review pass uses low reasoning and the same model unless `reviewModel` is set. Disable the extra request with `review: false` if request count matters more than the review pass.

### Echo rejection

In large batches a model sometimes returns the source text unchanged or reworded in the source language. The verifier rejects such translations:

- Exact echo: the translation equals the source after removing placeholders, tags and linked messages and ignoring case and whitespace. Sources with fewer than 4 letters are never echoes.
- Near echo: at least `ai.echoThreshold` (default `0.8`) of the source words with 4 or more letters appear unchanged in the translation. Only checked for sources with at least 3 such words. `echoThreshold: 1` turns near echoes off.

Allowed: source values listed in `qa.unchangedAllowlist` (compared with the value as written in the source file), glossary terms whose target equals the source term, and target locales in the source language (`de` to `de-AT`).

Echoed items of a batch are requested again in halves, down to single items. Each single item then gets a request of its own with an echo hint: translate the text, unless it is a name, code, unit or loanword that is identical in the target language, and then return it unchanged. If that request returns the source again (`Details`, `Status`, `IBAN`, `E-Mail` or `Diesel` are often the same in the target language), the value is accepted and written. The usage report counts these values per locale (`Accepted echoes es: 3`) and lists their keys below (up to 20 per locale), `engine.translate()` returns them in `acceptedEchoes` and `acceptedEchoIds`, and `lexaflow qa` still reports exact echoes as `unchanged` warnings, so you can check them or add them to `qa.unchangedAllowlist`. An echo that also fails another check (a missing placeholder, for example) is not accepted. Only other verify failures (placeholders, plural forms, length, encoding, script) fail an item and make the run exit with code 1.

With `translation.retries: 0` there is no single-item request: echoed items fail like other verify failures instead of being accepted.

Review corrections pass the same echo check; a correction that repeats the source is dropped.

With `ai.adaptiveBatch` (default `true`), lexaflow lowers the batch size of a locale when its batches keep failing: after 2 batches in a row where more than 20% of the items needed a retry, a split or failed, it halves the batch size for the rest of that locale's run (never below 5, never raised again during the run). The usage report prints a line per locale, for example `Batch size es: 40 -> 20 after batch 2`, and the result of `engine.translate()` has the changes in `batchSizeChanges`. The `--dry` estimate uses the configured `batchSize`.

```ts
ai: { echoThreshold: 0.9 },
qa: { unchangedAllowlist: ['Lexaflow', '{{count}} PDF'] },
```

### Rate limits, stops, and budgets

The built-in limits are approximate. Current free-tier defaults are 10 RPM and 250,000 TPM for Google flash models such as the default `gemini-3.6-flash` (15 RPM for flash-lite models, 5 RPM for other models), and 60 RPM and 500,000 TPM for Mistral. Paid defaults are 1,000 RPM and 1,000,000 TPM for Google flash models (4,000 RPM and 4,000,000 TPM for flash-lite models, 150 RPM and 1,000,000 TPM for other models), and 300 RPM and 2,000,000 TPM for Mistral. Anthropic defaults to 1,000 RPM and 400,000 TPM (roughly usage tier 2; lower tiers get 429 responses with a retry delay, which lexaflow waits for), OpenAI to 500 RPM and 200,000 TPM. Subscription providers have no built-in rate limit; their plan limits apply. Provider 429 responses remain authoritative. Set `ai.rateLimit.rpm`, `tpm`, or `rpd` to use limits from your account.

When a daily quota, persistent rate limit, or budget stops a run, lexaflow writes completed translations and its lock file. It leaves unfinished items pending. Run the same command later to continue. A stopped run exits with code 4. In `--ci` mode it still exits with code 4.

Set `translation.maxCost` or pass `--max-cost <usd>` for estimated request admission at provider list price, including on the free tier. The CLI flag overrides the config value. Estimates, reservations and measured list-price totals guide admission; this is not a guaranteed final invoice ceiling. If price data is missing, lexaflow stops instead of running without the threshold. Subscription runs are the exception, see [Subscription providers](#subscription-providers-experimental). `--dry` compares its offline estimate with the same threshold.

Usage counts dispatched attempts, including failed requests, retries and requests stopped after dispatch. Setup checks and unsent requests do not count. Available measurements survive invalid output, truncation and partial stops. `inputTokens`, `outputTokens` and `cacheReadTokens` can be unknown independently, so an unknown contribution makes that aggregate component unknown while per-attempt evidence retains known values. Measured zero stays zero. CLI tables print `unknown`; JSON and library results retain `null`.

`AdapterUsage` and `AdapterEstimate` input/output token fields can be `null`; usage also has optional nullable `cacheReadTokens`. Numeric consumers must check each field before formatting or adding it. Do not use `value ?? 0` when totaling attempted usage. Built-in usage can include `attempts` with individual observations, preserving actual model identity where the provider reports it. A configured model used for pricing does not prove which model ran, and mixed-model totals display `multiple models`.

With `maxCost` set, unknown prior paid-equivalent spend stops further paid-provider admission rather than resetting the spent amount to zero. The subscription exception for unavailable model prices still applies.

### Estimate range

`--dry` and the estimate before a run print a range per locale and in total, for example `Range de: $0.021 (0.017–0.028, uncalibrated)`. Until earlier runs of the same model and language have corrected it, the high end is 1.3 times the estimate; after that the line says `calibrated from N items`. `--max-cost` checks each request against the high end. The correction is stored in `.lexaflow-calibration.json` next to the lock. It is local run data: keep it out of Git (`lexaflow init` and `lexaflow lock setup-git` add it to `.gitignore`). `ai.calibration: false` turns it off. `--json` has the range in `estimate.perLocale[locale].range` and `estimate.total.range`. When translation and review use different models, the usage summary adds one row per model.

### Cost and prompt caching

Every translate and review request repeats the same prefix: the instructions (rules, formality, custom instructions, locale notes) and the output schema. Only the items, with their context, notes, glossary entries and term notes, differ. Two things keep that repetition cheap:

- **Full batches.** Each item carries its own `context` and example, so a batch is filled with up to `batchSize` items whatever their context. Items with the same context stay next to each other. A shared context is repeated in every item that has it, which costs a few tokens per item but far less than a request per context. A project with many distinct `$context` strings does not send one small request per context. (DeepL still groups by context: its API takes one context per request.)
- **Prompt caching.** OpenAI and Mistral cache the prefix on their own (lexaflow sends a cache key). Anthropic caches only a marked prefix: with `ai.promptCache` (default `true`) lexaflow marks the instructions, and the output schema renders before them, so both are cached. The first request of a prefix writes the cache entry, and later requests within 5 minutes read it. A cache write costs 1.25 times the input price. A cache read costs 0.1 times the input price on most models, 0.05 times on Claude Sonnet 5.5 and Opus 5.5 (see Anthropic's pricing page). A locale run sends its first request alone and the rest in parallel once that answer is in, since parallel requests sent before the first write all miss the cache. If that first answer takes longer than 2 minutes, the others go ahead and each pays the write. Cache reads do not count toward Anthropic's input token rate limit (Claude Haiku 3.5 excepted), so lexaflow's limiter leaves them out too. The prefix differs per locale, per model and between plural and non-plural batches, so each of these writes its own entry.

Anthropic ignores a marked prefix that is shorter than the model's minimum (512 tokens for most 5.x models, 1,024 for Claude Sonnet 5, 1,024 to 4,096 for older ones). lexaflow does not mark such a prefix. Set `promptCache: false` to send no marker at all.

The run summary prices cache writes and reads from the usage the provider reports, and the `Cache read` column shows the tokens read from the cache. `--dry` and `--max-cost` assume the same: per locale and prefix, one write and then reads, as long as the model's minimum is known and reached. With an unknown model, the estimate assumes no caching. A run with long pauses (rate limits, a slow review model) can let entries expire and write them again, so the real cost can be a little higher than the estimate. A prefix that only one planned request of a locale run uses (often the single flagged-review request) is sent without a marker, since its write would cost more than plain input and nothing would read it; the estimate does the same.

#### How the Anthropic estimate is calibrated

The estimate counts tokens with the `o200k_base` encoding offline. Claude's tokenizer counts more tokens for the same text, and more for non-English text than for English. The factors were measured with Anthropic's token counting endpoint (`count_tokens`, free) on real translate requests of a project with an English source and several target languages:

- Prompt (instructions and items): between 1.4 and 1.8 times, more for the JSON items than for the instructions; lexaflow uses 1.58.
- Answer: 1.66 to 1.86 times for the whole JSON answer, measured on Claude Haiku 5.5; lexaflow uses 1.75.
- Per request the API adds the output schema and its format prompt. lexaflow counts the schema of each request like the prompt and adds 184 tokens for the rest.

The estimate then adds retries for 1 percent of the items, collected into requests of 10, and assumes 2 percent flagged items for `review: 'flagged'` (`ai.reviewFlaggedShare`). The numbers are estimates: other languages, longer notes or a different retry rate change the result, so compare the summary after a run with `--dry` before you set `--max-cost` close to it.

For example, a locale run of 100 requests with a 2,000-token prefix on a model with a $3 per million input price spends $0.60 on the prefix without caching. With caching (reads at 0.1 times) it is one write (2,000 × 1.25) and 99 reads (2,000 × 0.1 each), about $0.07.

### Message Batches (Anthropic)

With `ai.batch: true` or `--batch`, an Anthropic run sends the first request of every batch of every locale as one [Message Batch](https://platform.claude.com/docs/en/build-with-claude/batch-processing) instead of one request at a time. The trade-off:

- **Half price.** Anthropic bills every token of a batch at 50 percent of the list price. Requests that errored, were canceled or expired are not billed ([Retrieving batch results](https://platform.claude.com/docs/en/build-with-claude/batch-processing#retrieving-batch-results)).
- **Waiting.** Most batches end within an hour; Anthropic allows up to 24 hours, after which unfinished requests expire. The run waits and prints its progress (`Batch msgbatch_…: 312/1200 done, 2 errored, 18 min`), polling after 30 seconds and then less often, up to every 5 minutes. Use it for a full or large run that nobody waits for, not for a few changed keys.
- **No cache marker in the batch.** Batch requests run in any order and in parallel, so cache hits inside a batch are best effort. lexaflow sends them without a marker: the cost is then known in advance and `--max-cost` checks it exactly. When the instructions are long and the batches small, the cached synchronous run can cost less than the batch; compare `--dry` with and without `--batch`.

Only the first answer of each batch comes from the Message Batch. Everything that follows goes the usual synchronous way with its limits: requests that errored or expired in the batch, echo retries, items that fail verification, plural retries, invalid answers, and the review (`review: true` or `'flagged'`). `--dry --batch` shows one estimate with the split: the batch share at batch prices and the expected synchronous follow-ups.

```text
Batch: 120 request(s) at batch prices $1.84, synchronous follow-ups 9 request(s) $0.21 (no cache marker in the batch)
```

The batch is recorded in `.lexaflow-batch.json` next to the lock file before it is submitted, and its id as soon as Anthropic returns it. The file holds the batch ids, the locale, the custom id and a hash of each request, the model and a hash of the endpoint; no API key and no source text. `lexaflow init` and `lexaflow lock setup-git` add it to `.gitignore`. `--check`, `validate`, `status` and `qa` ignore it.

- **Rerun after a stop.** A crash, Ctrl-C or `--batch-timeout <minutes>` (default 1440) leaves the batch running and recorded. The next `translate --batch` resumes it instead of submitting again, and downloads its results (free) when it has ended. Results stay available for 29 days after the batch was created. With an older record the run stops with exit code 2: the earlier batch was billed and its results are gone, so lexaflow does not pay again without asking. Drop the record with `--batch-discard`, then rerun with `--batch` to submit again.
- **Crash before the id was recorded.** The next run looks for a batch of the same size created within 10 minutes before or after the submission (clock skew). It adopts exactly one match; with none or several it stops with exit code 2. Check the batches of your workspace, then rerun with `--batch-adopt <id>`, or drop only that record with `--batch-discard-pending` (other recorded batches and their paid results stay, also when `--batch-adopt <id>` cancels the lost one).
- **A run without `--batch`** while a batch is recorded stops with exit code 2, so nothing is translated (and paid) twice. Resume with `--batch` or drop the record with `--batch-discard`.
- **Partly written locale.** A stop inside a locale (budget, quota, Ctrl-C) still applies the paid results of that locale's later batches in the same run; only the synchronous follow-ups stop. The record keeps, per request, hashes of its item ids (no ids, no text). When some items of a locale were written and others are pending, the next run rebuilds every recorded request whose items are all still pending exactly as submitted, answers it from its result, and batches the leftover items synchronously (the cap check counts them). A recorded request counts as done only when none of its items is pending any more.
- **Counted once.** A run reports the cost of the batch results it downloads; a later run of the same batch shows that cost as counted by an earlier run and leaves it out of its own total and cap.
- **Changed source.** A result whose request changed since submitting (another source text, config or model) is not used, and that request goes synchronously. A result with an unknown custom id is dropped. The summary counts both, and their cost is part of the batch cost: they were billed.
- **`--batch-cancel`** cancels the recorded batch and waits until it ended; the next `--batch` run uses the finished results and translates the rest synchronously. **`--batch-discard`** cancels a running batch first (a running batch keeps billing) and then removes the record. A batch whose id was never recorded is not guessed: it is cancelled only with `--batch-adopt <id>`; without it `--batch-cancel` stops with exit code 2 and `--batch-discard` only drops the record and warns that the batch may still run. None of them translates anything.
- **Cost cap.** Before submitting, `--max-cost` compares the batch estimate with the cap and submits nothing above it (exit code 4). After the results, it adds the real batch cost (from the usage in the results, at batch prices) to the expected follow-ups, including requests the batch does not answer (errored, expired, changed or added since submitting) at synchronous price; above the cap the run stops before the follow-ups with exit code 4 and keeps the record, so a rerun with a higher cap uses the results without submitting again. The batch cost counts once for the whole run: the synchronous follow-ups of every locale are admitted against the cap minus the batch cost and what they spent so far. The usage summary shows one total with the batch cost in it. The cap applies per run: a run that stops at the check after the results leaves the batch cost to the rerun, which checks it again against its own `--max-cost`; once a run goes on with the results, later runs no longer count them.

The record is removed once every locale with results was written. When a locale did not finish (a provider error, `failureMode: 'abort'`, a stop or a write conflict), the record stays and the next `--batch` run downloads the results again (free) instead of submitting. Batches are limited to 100,000 requests or 256 MB; a larger run is split into several batches. `--watch` always translates synchronously, and other providers do not support `batch`.
