# lexaflow

lexaflow translates JSON, JSON5, and YAML source catalogs into Vue i18n, Nuxt i18n, or i18next JSON. Use Anthropic API or your logged-in Claude Code or Codex subscription; Google, Mistral, OpenAI, and DeepL are also supported.

Version 0.8.0 introduces grouped lock v8, strict missing-only translation and human-edit preservation. Version 0.7.0 uses the older lock format. Follow the [v8 migration guide](docs/migration.md) when upgrading, and read the [release notes](CHANGELOG.md) for breaking changes.

## Install

Supported Node.js versions are `^22.22.0`, `^24.11.0`, or `>=26.0.0`.

The packages are published to the npm registry. Point the `@bosdev` scope at that registry in `.npmrc` and authenticate with a token that can read packages:

```ini
```

```sh
pnpm add -D @bosdev/lexaflow @bosdev/lexaflow-library
pnpm exec lexaflow init
```

`init` creates `lexaflow.config.ts` and `locales/source/common.json`. The config contains commented examples for all AI providers. In a git repo, `init` also ignores `lexaflow.config.local.*` and private transaction artifacts, and registers the local lock merge driver. It does not create or change an environment file.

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

`translate` also accepts `--mode incremental|missing`, `--human-edits preserve|replace`, `--json`, `--force`, `--include-adopted`, `--reset-lock`, `--prune`, `--provider <name>` (adapter), `--ai-provider <name>`, `--ai-model <id>`, `--max-cost <usd>`, `--check`, `--non-interactive`, `--ci`, `--verbose`, `--quiet`, and `--config <path>`. Anthropic runs also take `--batch`, `--no-batch`, `--batch-timeout <minutes>`, `--batch-cancel`, `--batch-discard`, `--batch-discard-pending`, and `--batch-adopt <id>` (see [Message Batches](#message-batches-anthropic)).

Config-backed commands find their config file in this order: its own `--config <path>`, a global `--config <path>` before the command name (`lexaflow --config i18n/lexaflow.config.ts qa`), the `LEXAFLOW_CONFIG` environment variable, then the default lookup (`lexaflow.config.*` in the working directory). An explicit path (flag or variable) that does not exist stops with a configuration error and exit code 2. In a monorepo, set `LEXAFLOW_CONFIG` once in the script instead of repeating the flag:

```json
{ "scripts": { "i18n": "LEXAFLOW_CONFIG=i18n/lexaflow.config.ts lexaflow" } }
```

`defineConfig` accepts the config as written in the file: nested fields with a default (such as `output.namespaceMode` or `interpolation.suffix`) may be left out. `provider` chooses or lists AI providers. `lock merge` copies supported v8 group states into the current lock under selected namespaces (see [Namespaces and file layout](#namespaces-and-file-layout)). `import` converts an existing runtime file into JSON, JSON5, or YAML source without loading project config or creating a translation lock:

```sh
pnpm exec lexaflow import --format vue-i18n --input existing/en.json --output locales/source/common.json5 --locale en
```

Import preserves runtime strings and dense arrays, not lost DSL context or translator intent. Conversion that would lose runtime content is refused.

For CI:

- `--check` translates and writes nothing. It exits with code 3 when work is unresolved in the selected mode, and 0 otherwise. It lists the pending keys per locale by reason (`missing`, `stale`, `invalid`, ...), ten per locale in text; `--json` has the list in `pendingGroups` (at most 50 per locale) and the rest counted in `pendingGroupsOmitted`. `status` lists them the same way. It needs no provider, estimate, or API key. Missing mode checks absence only; incremental mode also reports stale, invalid, untracked, drifted, or count-incomplete work, including protected values.
- `--non-interactive` never shows a prompt, also in a terminal. Without a terminal there is no prompt anyway. Use it in a job that translates; saving or committing the result is the consumer workflow's choice.
- `--ci` is kept for existing setups: no prompts, and the command exits with an error after translating when anything was translated or failed.

`translate` constructs a provider only for eligible live work. Protected pending values need no key. A no-work run can still synchronize provider-free source-locale artifacts; unchanged output and lock bytes stay unchanged. Run `pnpm exec lexaflow --help` or `pnpm exec lexaflow <command> --help` for the full syntax.

## Translation selection and CI

`translation.mode` defaults to `incremental`; `translation.humanEdits` defaults to `preserve`. CLI flags override the config for one run:

```ts
translation: { mode: 'incremental', humanEdits: 'preserve' }
```

| Mode or flag | Behavior |
| --- | --- |
| `--mode missing` | Translate only absent emitted target messages. Preserve every present value and its lock state, including empty, invalid, stale, human-edited, untracked, and count-incomplete values |
| `--mode incremental` | Translate missing or changed eligible messages. Protected unresolved values remain visible as pending |
| `--human-edits preserve` | Protect human/baseline values, observed drift, and present untracked output |
| `--human-edits replace` | Permit replacement within incremental selection. It never overrides missing mode's presence filter |
| `--force` | Refresh selected eligible messages; still preserve protected values by default |
| `--force --include-adopted` | Explicitly replace protected values in the selected scope. An explicit `--human-edits preserve` conflicts |
| `adopt --origin machine` | Accept present values as machine-made: a changed source makes them stale and incremental runs retranslate them. Refused for hand-written locales |
| `--prune` | Explicitly remove selected orphan target leaves in incremental mode, including an orphan that blocks a key turned into a namespace or back (`OUTPUT_PATH_BLOCKED`). Other locales and namespaces remain untouched |

Missing mode rejects `--force`, `--prune`, and `--reset-lock` before side effects. `--include-adopted` requires `--force`. Unknown target keys remain in every locale unless explicitly pruned. An unreadable or malformed output file fails before provider requests; it is never treated as an empty catalog.

For example, German source `{ "save": "Speichern", "cancel": "Abbrechen" }` and English output `{ "save": "Save changes" }` become `{ "save": "Save changes", "cancel": "Cancel" }` in missing mode. A later German edit does not replace the present English wording. A present `"cancel": ""` stays empty and is reported by QA.

The [CI guide and inactive workflow templates](docs/ci-translation.md) cover trusted secrets, budgets and partial-result artifacts. Both CI recipes below fill missing messages only. Configure `sourceLocale: 'de'` and the intended `targetLocales`, inject `ANTHROPIC_API_KEY` through the CI secret mechanism, then run:

```sh
# PR: German to missing English messages
pnpm exec lexaflow translate --provider ai --ai-provider anthropic --locales en --mode missing --human-edits preserve --non-interactive --max-cost 2 --json > translation.json
pnpm exec lexaflow translate --locales en --mode missing --check
pnpm exec lexaflow qa --locales en

# Dedicated run: German to missing messages in every configured target, including English
pnpm exec lexaflow translate --provider ai --ai-provider anthropic --mode missing --human-edits preserve --non-interactive --max-cost 2 --json > translation.json
pnpm exec lexaflow translate --mode missing --check
pnpm exec lexaflow qa
```

The budget is an example estimated admission threshold, not a guaranteed vendor charge ceiling. Run secret-bearing jobs only for trusted code. These commands do not install a workflow, commit or push changes, or trigger a remote job. Capture nonzero exits and retain coherent partial output, lock, report, and recovery evidence instead of hiding failure. Presence or staleness alone does not fail missing-only translation. Mandatory structural error diagnostics can still return a nonzero exit while preserving the existing value; run QA separately for the full quality gate.

A mutating translation may also synchronize the German source-locale runtime artifact, reported as `sourceFilesWritten`; target locale filters do not suppress it. `--dry` and `--check` write nothing, including source artifacts. Untouched target files stay byte-identical; adding a key can reserialize the selected file while retaining its existing values.

Array indices are typed paths, not object keys. A new array or append commits only when all required new descendants pass validation; failed or unselected siblings withhold the extension, retaining the old length without holes, null fillers, or shifted values. Partial plural or gender output never commits half a runtime message. For i18next, put structured plural/gender variants under a named key inside an array item, rather than directly at an array index.

For deliberate refresh outside these CI recipes:

```sh
pnpm exec lexaflow translate --mode incremental --locales fr --keys 'checkout.*' --force --human-edits preserve
pnpm exec lexaflow translate --mode incremental --locales fr --keys 'checkout.*' --force --human-edits replace
```

## Adopting existing translations

Present output without a target lock state is untracked and protected by default. A changed tracked value is treated as a human edit. Incremental translation reports unresolved protected values instead of replacing them or silently declaring them current. Inspect the wording, then accept it explicitly:

```sh
pnpm exec lexaflow adopt --locales en --dry
pnpm exec lexaflow adopt --locales en
```

`adopt` validates selected present values and updates only lock state; it never rewrites their wording. Unrecorded values become `baseline`, and accepted changes to existing state become `human`. Missing leaves stay missing, invalid leaves stay unaccepted, and unrelated locales retain their state. The command reports adopted, hand-edited, unchanged, missing, and invalid counts; invalid values make it exit nonzero.

Accepting unchanged wording after a source change advances its input baseline. A value is unchanged only when both its value and current input already match. Adoption therefore trusts the maintainer's freshness judgment and cannot reconstruct when or how an old translation was produced. Do not run unconditional adoption before every CI translation: that would accept stale wording without review.

### Adopting machine-made locales

`baseline` protects a value: when its source changes, a normal run reports it as pending but does not replace it. For locales that a model wrote, use `--origin machine` so their values stay replaceable:

```sh
pnpm exec lexaflow adopt --locales fr,es --origin machine --dry
pnpm exec lexaflow adopt --locales fr,es --origin machine
```

| Value | `--origin machine` writes |
| --- | --- |
| Untracked, or any value with `--reset-lock` | `machine` for the current source. This trusts your claim that the locale is machine-made: a translation a person added before any adoption also becomes `machine` |
| Recorded `baseline`, same wording | `machine` with the recorded input: conversion does not accept the current source, so stale values stay stale and the next incremental run translates them; current values need no work |
| Recorded `machine`, same wording | Unchanged |
| Recorded `human`, or wording that differs from the recorded value | `human`, exactly as plain `adopt` (a changed value is a hand edit and is never made replaceable) |

After that, a changed source makes these values stale and `translate --mode incremental` retranslates them without `--force`. `--mode missing` still leaves present values alone, a later hand edit is recorded as drift and protected, and `review` no longer skips them. Each adopt result always has an `origins` count per locale (`machine`, `baseline`, `human`): the states written, or with `--dry` the states that would be written. The text output shows it with an explicit `--origin`. `--origin machine` is refused (exit 2) for locales in `handWrittenLocales`. Do not use it for locales whose wording people wrote or checked; adopt those with the default `baseline`.

A rebuild cannot tell who wrote a value, so a recorded baseline is converted even when a person wrote it before the rebuild. There is no command to mark single keys as hand-made again: `adopt` works per locale and has no key filter. A value becomes `human` again only when its wording changes (a later edit is recorded as drift). If a locale holds known hand-made values that must stay protected, adopt that whole locale with the default `baseline` instead, or list it in `handWrittenLocales`.

Human and baseline values remain protected even with `--force`. Explicit replacement needs `--human-edits replace`, or `--force --include-adopted`. Ordinary adoption needs a supported v8 lock; legacy v6/v7 rebuilding requires the explicit [snapshot and reset procedure](docs/migration.md).

## Hand-written locales

Some projects keep English written by people next to German source and let AI maintain other targets. Every `handWrittenLocales` entry must also appear in `targetLocales`:

```ts
export default defineConfig({
  sourceLocale: 'de',
  targetLocales: ['en', 'fr', 'cs'],
  handWrittenLocales: ['en'],
})
```

During a mutating incremental run, a hand-written locale:

- Translates absent messages.
- Refreshes stale machine values (origin `machine`) only while their valid current value still matches the recorded value.
- Keeps adopted (`baseline`) and accepted (`human`) values when the source changes. They count as `outdatedProtected`, `status` and the summary show them, and a `HAND_WRITTEN_OUTDATED` warning names the locale. They are not pending and do not fail `translate`, `--check` or the Nuxt build. Update them by hand, then run `adopt` for the locale.
- Accepts valid untracked or edited values for current input without changing wording.
- Preserves invalid present values without accepting them; reports them as invalid and unresolved.

This policy overrides force, human replacement, and automatic count expansion. Both standalone and inline review skip the locale; `review` reports `skipped.handWritten`. Status retains `handWritten` and a terminal marker. Hand-written reports keep their existing fields, with per-target input hashes replacing legacy entry-wide `outdated` markers.

Missing mode translates only absence and never accepts present values. Dry/check runs never write acceptance. Invalid present strings, wrong plural layouts, numbers, and null stay untouched; QA/validation expose the defects, and malformed JSON stops the command. Orphans remain until explicit incremental `--prune`, just as in other locales.

Removing a locale from the list restores ordinary mode/human policy. Existing human/baseline origin remains protected under preserve; stale values do not become an implicit authorization to replace them. `adopt` remains a deliberate one-off acceptance; the configured policy performs its valid incremental acceptance on each mutating run.

## Lock file

Grouped lock v8 records one state per emitted runtime message and target locale. A Vue pipe string counts once, even when it has several plural forms. A GroupId is canonical JSON `[namespace, typedRuntimeKey]`; string keys and numeric array indices remain distinct. Hashes are portable SHA-256 values, independent of checkout paths.

```json
{
  "version": 8,
  "revision": 1,
  "groups": {
    "[\"common\",[\"nav\",\"home\"]]": {"targets":{"en":{"valueHash":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","inputHash":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","origin":"machine"}}},
    "~": null
  }
}
```

Each target state holds `valueHash`, `inputHash`, and `origin: 'machine' | 'human' | 'baseline'`, plus optional `count` and policy-bound `reviewed` memory. There is no entry-wide source hash, adopted list, or outdated list. Source changes and adoption in one locale never clear another locale's state. The sorted one-group-per-line layout, `"~": null` sentinel, trailing newline, and lack of timestamps keep unchanged bytes stable. Changed project transactions advance `revision`; no-op runs do not.

Register the Git merge driver once per clone from the project root:

```sh
pnpm exec lexaflow lock setup-git
```

It adds `<lock file> merge=lexaflow` to `.gitattributes` and sets the local driver to `pnpm exec lexaflow lock merge-driver %O %A %B`. `--command '<command>'` overrides the invocation. Commit `.gitattributes`; local Git configuration is not shared. `init` performs the same setup in a Git repository.

The driver merges complete group/locale states. Disjoint locale changes can merge; divergent changes to the same target state conflict rather than combine incompatible provenance. It retains ours for conflicts, prints their IDs, and exits 1 with valid JSON for inspection. A changed merge uses the maximum applicable input revision plus one; a no-op keeps destination bytes and revision. Inspect output and lock together, then use status/QA and resolve the conflict deliberately. Text merging remains Git's fallback without the driver.

All older locks, including entry-based v6 and v7, are refused. There is no automatic converter or reset. Back up matching package/config/source/output/lock files, validate offline independently of the old lock, then explicitly `adopt --reset-lock --locales <targets>` as described in the [migration guide](docs/migration.md). Never delete a lock merely because a command cannot read it.

Writes use scoped local writer guards and recoverable output/lock journals. Interrupted work can require recovery before another mutation; preserve recovery evidence. Read-only commands do not repair it. Recovery targets process interruption on supported local filesystems, not unconditional power-loss survival, network filesystems, or atomic writes across arbitrary applications.

Existing projects should ignore exactly these private artifacts; `init` and `lock setup-git` add them explicitly:

```gitignore
*.lexaflow-transaction.json
*.lexaflow-transaction.json.*.stage
*.lexaflow-????????-????-????-????-????????????.stage
*.lexaflow-????????-????-????-????-????????????.backup
*.lexaflow-write/
*.lexaflow-write.????????-????-????-????-????????????.stage
```

Keep the normal translation lock and source/output artifacts tracked. Ignoring recovery files is not permission to delete them during recovery.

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

Subscription runners currently require POSIX process groups on Linux or macOS; Windows fails before native startup. Both use an empty temporary working directory and exclude API keys, Node startup code and ambient proxy/CA overrides from child environments. Claude disables user/project setting sources, hooks, plugins, skills, MCP and ordinary tools, while retaining the SDK's structured-output helper. It verifies subscription account information before sending the prompt. Codex starts in the temporary directory with a temporary `HOME` and `CODEX_HOME`; only `auth.json` links to the configured vendor auth location. This requires file-backed Codex authentication; keyring-only logins are unsupported and fail authentication rather than falling back to API access. For a keyring-only setup, configure the vendor option `cli_auth_credentials_store = "file"` and sign in explicitly with `codex login` before rerunning Lexaflow. Lexaflow never extracts keyring credentials or runs login automatically. Its read-only sandbox disables tool network access and web search; the subscription service still needs network access. The login method is forced to ChatGPT. Unexpected tool events abort the batch.

Lexaflow owns the native process handles and POSIX groups. Shutdown sends SIGTERM, escalates to SIGKILL within the original shutdown interval, and awaits native exit. Codex uses the pinned SDK's public executable override through a temporary byte bridge; cleanup also observes that bridge's exit. Controlled fake executables under the actual pinned SDKs test startup settings, cancellation, failures and noncooperative children without vendor generation. These tests do not certify every vendor configuration. Managed administrator settings/hooks, processes that detach from the owned group and uninterruptible OS processes remain outside this boundary. Claude can use its vendor auth/config storage; Codex auth refresh can reach the linked auth file. Vendor diagnostics and managed state outside the working directory may persist. This is not a universal OS sandbox or a zero-persistence mode. Recheck these controls and process tests on each SDK upgrade.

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
| `promptCache` | `true` | Anthropic only: marks the repeated part of each request for prompt caching. See [Cost and prompt caching](#cost-and-prompt-caching) |
| `batch` | `false` | Anthropic only: sends the first pass as a Message Batch at half price; results take minutes to hours. See [Message Batches](#message-batches-anthropic) |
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

The request carries each matching note once, under its term, and one rule: follow the notes when choosing the word, never copy them into the translation, and never add a word from a note that the source does not contain. Translate, review, the flagged review and `glossary suggest` requests get them. A request whose batch contains no term is the same as without notes. The `--dry` estimate counts the note tokens.

A note and a glossary entry for the same term are both sent: the glossary fixes the word for a locale, the note explains the meaning for every locale. A longer glossary key covers the note of a shorter term inside it ([Overlapping glossary keys](#overlapping-glossary-keys)).

Write a note as the plain meaning first and put context after "e.g.": `Fruit press (e.g. for apple cider)` instead of `Fruit press for apple cider`. A qualifier that reads like content can end up in the translation (`Kelter reinigen` as "Clean the cider press").

Each matching note adds about 20 to 25 tokens to a batch, and the rule about 50 more once per batch. `customInstructions` go into every request. Prefer a note over a long list of definitions in `customInstructions`.

Adding or changing notes, glossary, style instructions, or formality never makes translations pending. In v8, those edits invalidate relevant policy-bound review acceptance automatically; legacy v7 memory needed explicit `--recheck`. Review still selects QA findings only, so an unflagged meaning/style refresh requires deliberate scoped translation:

```sh
pnpm exec lexaflow translate --mode incremental --locales en --force --keys '{door.lock,bike.lock_*}' --human-edits preserve
```

Find the keys with `rg -ni 'schloss' i18n/source`. `--keys` takes one glob, including brace alternatives. Force preserves human/baseline values unless replacement is explicitly authorized. `review --recheck` remains available to bypass otherwise valid memory; it does not make review select unflagged values. Source DSL `$context`, `$note`, and `$example` edits do change actual input freshness.

### Overlapping glossary keys

A glossary key does not apply where a longer key's match covers it. With the keys `key` and `car key`, the source "Lost car key" applies only `car key`: the output needs only that key's translation, and the request sends only that entry. Where the shorter key also occurs on its own ("Car key or key card"), it applies too.

The rule holds for the `glossary` check of `qa` (`checkValue`), for the entries sent with translate and review requests, and for the flags of `review: 'flagged'`. Matching is on the source text as written: case-insensitive, whole words, no inflection. Two matches that overlap without one containing the other both apply ("Traffic light pole" with the keys `traffic light` and `light pole`); a third key inside one of them (`pole`) does not. Keys that differ only in case match the same text and both apply.

A longer glossary key also covers [term notes](#term-notes) inside it: with a note for `light` and the glossary key `traffic light`, "Traffic light" does not send the note of `light`. Give the longer key a note of its own when it needs one.

### Drafting a glossary

`ai.glossary` maps source terms to target terms per locale; only terms that occur in a batch are sent. Where keys overlap in a source text, a longer key wins (see [Overlapping glossary keys](#overlapping-glossary-keys)). `glossary suggest` drafts these entries into a file for review:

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

`--dry` prints the term count and the estimate and sends nothing. `--max-cost <usd>` stops before sending when the estimate is above the cap, and caps the requests as in `translate`. Exit codes match `translate`: 2 for usage or config errors, 1 when some terms failed, 4 when a budget or quota stopped the run.

`gemini-3.6-flash` is the Google default. Use `gemini-3.7-flash` for a quality upgrade. `mistral-small-latest` is the Mistral default. Use `mistral-medium-latest` for a quality upgrade.

The translation pass requests no reasoning by default. A model can raise this to its supported minimum. Claude Code has no "none" level, so `claude-code` maps `none`, `minimal` and `low` to its lowest effort, and `codex` maps `none` to `minimal`. For `anthropic` and `openai`, the assumption that the default models accept no reasoning has not been tested against the live APIs yet. The review pass uses low reasoning and the same model unless `reviewModel` is set. Disable the extra request with `review: false` if request count matters more than the review pass.

### Reviewing only flagged items

`review: 'flagged'` reviews only the items that need it. After every batch of a locale is translated, the warning checks of [`qa`](#checking-the-output) run on each translation: glossary term missing, value unchanged, length ratio outlier, capitalization mismatch, mis-decoded characters, letters of a foreign script and letters outside the target language's alphabet. Checks with severity `off` or `info` are skipped, so length outliers are flagged only when `qa.severity.length` is `warning` or `error`.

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

The `qa` section applies: `lengthRatio`, `unchangedAllowlist`, and `severity` set to `'off'` to skip a check. The log reports per locale how many items were flagged and how many review requests were sent, and the usage report after `translate` prints `Review flagged es: 12 of 340 item(s)` (`reviewFlagged` in the result of `engine.translate()`). The `--dry` estimate cannot know the real share, so it assumes that 2 percent of the items are flagged (`ai.reviewFlaggedShare`, a number from 0 to 1) and says so; the `leftover` trigger does not change that assumption. Set the share from the `Review flagged` lines of earlier runs.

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
qa: { unchangedAllowlist: ['Lexaflow', '{count} PDF'] },
```

### Rate limits, stops, and budgets

The built-in limits are approximate. Current free-tier defaults are 5 RPM and 250,000 TPM for the default Google model, and 60 RPM and 500,000 TPM for Mistral. Paid defaults are 150 RPM and 1,000,000 TPM for Google, and 300 RPM and 2,000,000 TPM for Mistral. Anthropic defaults to 1,000 RPM and 400,000 TPM (roughly usage tier 2; lower tiers get 429 responses with a retry delay, which lexaflow waits for), OpenAI to 500 RPM and 200,000 TPM. Subscription providers have no built-in rate limit; their plan limits apply. Provider 429 responses remain authoritative. Set `ai.rateLimit.rpm`, `tpm`, or `rpd` to use limits from your account.

When a daily quota, persistent rate limit, or budget stops a run, lexaflow writes completed translations and its lock file. It leaves unfinished items pending. Run the same command later to continue. A stopped run exits with code 4. In `--ci` mode it still exits with code 4.

Set `translation.maxCost` or pass `--max-cost <usd>` for estimated request admission at provider list price, including on the free tier. The CLI flag overrides the config value. Estimates, reservations and measured list-price totals guide admission; this is not a guaranteed final invoice ceiling. If price data is missing, lexaflow stops instead of running without the threshold. Subscription runs are the exception, see [Subscription providers](#subscription-providers-experimental). `--dry` compares its offline estimate with the same threshold.

Usage counts dispatched attempts, including failed requests, retries and requests stopped after dispatch. Setup checks and unsent requests do not count. Available measurements survive invalid output, truncation and partial stops. `inputTokens`, `outputTokens` and `cacheReadTokens` can be unknown independently, so an unknown contribution makes that aggregate component unknown while per-attempt evidence retains known values. Measured zero stays zero. CLI tables print `unknown`; JSON and library results retain `null`.

`AdapterUsage` and `AdapterEstimate` input/output token fields now allow `null`; usage also has optional nullable `cacheReadTokens`. Numeric consumers must check each field before formatting or adding it. Do not use `value ?? 0` when totaling attempted usage. Built-in usage can include `attempts` with individual observations, preserving actual model identity where the provider reports it. A configured model used for pricing does not prove which model ran, and mixed-model totals display `multiple models`.

With `maxCost` set, unknown prior paid-equivalent spend stops further paid-provider admission rather than resetting the spent amount to zero. The subscription exception for unavailable model prices still applies.

### Estimate range

`--dry` and the estimate before a run print a range per locale and in total, for example `Range de: $0.021 (0.017–0.028, uncalibrated)`. Until earlier runs of the same model and language have corrected it, the high end is 1.3 times the estimate; after that the line says `calibrated from N items`. `--max-cost` checks each request against the high end. The correction is stored in `.lexaflow-calibration.json` next to the lock. It is local run data: keep it out of Git (`lexaflow init` and `lexaflow lock setup-git` add it to `.gitignore`). `ai.calibration: false` turns it off. `--json` has the range in `estimate.perLocale[locale].range` and `estimate.total.range`. When translation and review use different models, the usage summary adds one row per model.

### Cost and prompt caching

Every translate and review request repeats the same prefix: the instructions (rules, formality, custom instructions, locale notes) and the output schema. Only the items, with their context, notes, glossary entries and term notes, differ. Two things keep that repetition cheap:

- **Full batches.** Each item carries its own `context` and example, so a batch is filled with up to `batchSize` items whatever their context. Items with the same context stay next to each other. A shared context is repeated in every item that has it, which costs a few tokens per item but far less than a request per context. A project with many distinct `$context` strings no longer sends one small request per context. (DeepL still groups by context: its API takes one context per request.)
- **Prompt caching.** OpenAI and Mistral cache the prefix on their own (lexaflow sends a cache key). Anthropic caches only a marked prefix: with `ai.promptCache` (default `true`) lexaflow marks the instructions, and the output schema renders before them, so both are cached. The first request of a prefix writes the cache entry, and later requests within 5 minutes read it. A cache write costs 1.25 times the input price. A cache read costs 0.1 times the input price on most models, 0.05 times on Claude Sonnet 5.5 and Opus 5.5 (see Anthropic's pricing page). A locale run sends its first request alone and the rest in parallel once that answer is in, since parallel requests sent before the first write all miss the cache. If that first answer takes longer than 2 minutes, the others go ahead and each pays the write. Cache reads do not count toward Anthropic's input token rate limit (Claude Haiku 3.5 excepted), so lexaflow's limiter leaves them out too. The prefix differs per locale, per model and between plural and non-plural batches, so each of these writes its own entry.

Anthropic ignores a marked prefix that is shorter than the model's minimum (512 tokens for most 5.x models, 1,024 for Claude Sonnet 5, 1,024 to 4,096 for older ones). lexaflow does not mark such a prefix. Set `promptCache: false` to send no marker at all.

The run summary prices cache writes and reads from the usage the provider reports, and the `Cache read` column shows the tokens read from the cache. `--dry` and `--max-cost` assume the same: per locale and prefix, one write and then reads, as long as the model's minimum is known and reached. With an unknown model, the estimate assumes no caching. A run with long pauses (rate limits, a slow review model) can let entries expire and write them again, so the real cost can be a little higher than the estimate. A prefix that only one planned request of a locale run uses (often the single flagged-review request) is sent without a marker, since its write would cost more than plain input and nothing would read it; the estimate does the same.

#### How the Anthropic estimate is calibrated

The estimate counts tokens with the `o200k_base` encoding offline. Claude's tokenizer counts more tokens for the same text, and more for non-English text than for English. The factors were measured with Anthropic's token counting endpoint (`count_tokens`, free) on real translate requests of a project with an English source and several target languages:

- Prompt (instructions and items): between 1.4 and 1.8 times, more for the JSON items than for the instructions; lexaflow uses 1.58.
- Answer: 1.5 to 1.8 times for the translated text, depending on the language; lexaflow uses 1.6.
- Per request the API adds the output schema and its format prompt: 271 tokens for the plain schema and 447 for the plural schema; lexaflow adds 300.

The estimate then adds retries for 1 percent of the items, collected into requests of 10, and assumes 2 percent flagged items for `review: 'flagged'` (`ai.reviewFlaggedShare`). With these values the estimate of one measured pilot run (Sonnet, several target languages) was 1 percent above its real cost with review and 3 percent below it for the translation requests alone. That is one run, not a guarantee. The numbers are estimates: other languages, longer notes or a different retry rate change the result, so compare the summary after a run with `--dry` before you set `--max-cost` close to it.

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

The batch is recorded in `.lexaflow-batch.json` next to the lock file before it is submitted, and its id as soon as Anthropic returns it. The file holds the batch ids, the locale, the custom id and a hash of each request, the model and a hash of the endpoint; no API key and no source text. Add it to `.gitignore`. `--check`, `validate`, `status` and `qa` ignore it.

- **Rerun after a stop.** A crash, Ctrl-C or `--batch-timeout <minutes>` (default 1440) leaves the batch running and recorded. The next `translate --batch` resumes it instead of submitting again, and downloads its results (free) when it has ended. Results stay available for 29 days after the batch was created. With an older record the run stops with exit code 2: the earlier batch was billed and its results are gone, so lexaflow does not pay again without asking. Drop the record with `--batch-discard`, then rerun with `--batch` to submit again.
- **Crash before the id was recorded.** The next run looks for a batch of the same size created within 10 minutes before or after the submission (clock skew). It adopts exactly one match; with none or several it stops with exit code 2. Check the batches of your workspace, then rerun with `--batch-adopt <id>`, or drop only that record with `--batch-discard-pending` (other recorded batches and their paid results stay, also when `--batch-adopt <id>` cancels the lost one).
- **A run without `--batch`** while a batch is recorded stops with exit code 2, so nothing is translated (and paid) twice. Resume with `--batch` or drop the record with `--batch-discard`.
- **Partly written locale.** A stop inside a locale (budget, quota, Ctrl-C) still applies the paid results of that locale's later batches in the same run; only the synchronous follow-ups stop. The record keeps, per request, hashes of its item ids (no ids, no text). When some items of a locale were written and others are pending, the next run rebuilds every recorded request whose items are all still pending exactly as submitted, answers it from its result, and batches the leftover items synchronously (the cap check counts them). A recorded request counts as done only when none of its items is pending any more.
- **Counted once.** A run reports the cost of the batch results it downloads; a later run of the same batch shows that cost as counted by an earlier run and leaves it out of its own total and cap.
- **Changed source.** A result whose request changed since submitting (another source text, config or model) is not used, and that request goes synchronously. A result with an unknown custom id is dropped. The summary counts both, and their cost is part of the batch cost: they were billed.
- **`--batch-cancel`** cancels the recorded batch and waits until it ended; the next `--batch` run uses the finished results and translates the rest synchronously. **`--batch-discard`** cancels a running batch first (a running batch keeps billing) and then removes the record. A batch whose id was never recorded is not guessed: it is cancelled only with `--batch-adopt <id>`; without it `--batch-cancel` stops with exit code 2 and `--batch-discard` only drops the record and warns that the batch may still run. None of them translates anything.
- **Cost cap.** Before submitting, `--max-cost` compares the batch estimate with the cap and submits nothing above it (exit code 4). After the results, it adds the real batch cost (from the usage in the results, at batch prices) to the expected follow-ups, including requests the batch does not answer (errored, expired, changed or added since submitting) at synchronous price; above the cap the run stops before the follow-ups with exit code 4 and keeps the record, so a rerun with a higher cap uses the results without submitting again. The batch cost counts once for the whole run: the synchronous follow-ups of every locale are admitted against the cap minus the batch cost and what they spent so far. The usage summary shows one total with the batch cost in it. The cap applies per run: a run that stops at the check after the results leaves the batch cost to the rerun, which checks it again against its own `--max-cost`; once a run goes on with the results, later runs no longer count them.

The record is removed once every locale with results was written. When a locale did not finish (a provider error, `failureMode: 'abort'`, a stop or a write conflict), the record stays and the next `--batch` run downloads the results again (free) instead of submitting. Batches are limited to 100,000 requests or 256 MB; a larger run is split into several batches. `--watch` always translates synchronously, and other providers do not support `batch`.

### Source hints

`$note` gives the model context. `$maxLength` is a positive integer limit for the final translated text. `$countMessage` (`true` or `false`) decides whether a one-form value is a count message, see [Count messages](#count-messages).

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

The AI adapter checks placeholders, linked messages, empty output, length limits, and required plural forms. Items that fail are retried after the locale's batches, collected into requests of up to 10 items, each with its earlier answer and the problem found. An item that fails again gets requests of its own until `translation.retries` is used up. Echoes keep their own path (see [Echo rejection](#echo-rejection)), and with `translation.failureMode: 'abort'` items are retried at once.

### Plural generation

Use structured `$zero`, `$one`, `$two`, `$few`, `$many`, and `$other` source forms when the source needs grammatical alternatives. Gender/context variants can contain plural forms; all members of one emitted message must pass before it commits. DeepL translates supplied forms but does not generate missing target forms.

`translation.fillPluralForms` defaults to `true` for i18next and `false` for Vue/Nuxt. Vue/Nuxt expansion beyond a source-count profile requires explicit CLDR mode and matching runtime rules. A named two/few/many layout or unsupported opaque pipe width fails before provider work instead of guessing a mapping.

### vue-i18n pipe plurals

A raw `|` is the Vue plural operator. Write a literal pipe as `{'|'}`. With the default `output.pipePlurals: 'source'`, ordinary pipe messages retain source-count layouts: one form, `one | other`, or `zero | one | other`. A structured sparse zero/other source gains an other-anchored one form. Source mode accepts zero/one/other categories; use CLDR mode for other named categories.

`output.pipePlurals: 'cldr'` maps source categories to the target locale's categories. An extra leading zero is retained. Every category contains a complete message, not a fragment. The model returns `forms: [{ category, text }]`; Lexaflow assembles them in the requested order. Missing, duplicate, unknown, blank, or raw-pipe-containing categories fail verification. Plain source-count responses and i18next remain strings.

With `output.pluralDecimals: 'last'`, the default, ordinary integer categories are used and fractional counts fall back to the final form:

| Target | Two-form source | Three-form source |
| --- | --- | --- |
| en, de, es | `one \| other` | `zero \| one \| other` |
| cs, sk | `one \| few \| other` | `zero \| one \| few \| other` |
| pl, ru, uk | `one \| few \| many` | `zero \| one \| few \| many` |

Default integer profiles omit decimal-only categories and categories used only for round millions. `output.pluralForms` overrides the category list per locale. Zero is placed first; other configured categories keep their order. A category omitted by an override falls back to the final actual form. Use a matching runtime helper rather than an independent hand-written index rule:

```ts
// lexaflow.config.ts
output: {
  pipePlurals: 'cldr',
  pluralDecimals: 'last',
  pluralForms: { fr: ['one', 'many', 'other'] },
}

// i18n.config.ts
import { pluralRulesFor } from '@bosdev/lexaflow-library/plural-rules'

export default defineI18nConfig(() => ({
  pluralRules: pluralRulesFor(
    ['cs', 'pl', 'ru', 'sk', 'fr'],
    { fr: ['one', 'many', 'other'] },
    { mode: 'cldr', decimals: 'last' },
  ),
}))
```

The browser-safe helper has no Node imports. Its optional third argument must match emitted mode and decimal policy. For source-count layouts, use `{ mode: 'source', decimals: 'last' }`. Existing one- or two-argument calls keep CLDR/decimal-CLDR defaults; they do not match a default `'last'` output profile automatically. Runtime selection uses the absolute count. Proven singleton slots may omit a count token only when the shared gate proves no other count can select that slot; ordinary repeated tokens, links, and literals still require exact parity. The gate knows singleton slots from a curated list of CLDR 49 rules: `one` in bg, ca, cs, de, el, en, es, fi, hu, it, nb, nl, pl, ro, sk, sv and tr (`one` selects only the integer 1), and `zero`, `one` and `two` in ar. Other languages, and languages whose `one` also selects other numbers (such as da, fr, pt, ru, uk and lv), keep the count token in every form.

#### Count messages

A single-form German source such as `{count} Dateien ausgewählt` can need multiple English or Czech forms. In CLDR mode (`vue-i18n` and `nuxt-i18n`), a message is count-aware when it has structured or pipe plural source forms, a placeholder named in `output.countVariables` (default `['count', 'n']`) that is not a display-only count label (below), or an existing value in any target locale with valid message syntax, at least two forms and exactly the plural forms of that locale (`pluralForms` and `pluralDecimals` applied). The last signal covers a source without a count placeholder whose count the application passes, for example `"Anhänge"` with a hand-written English `"Attachment | Attachments"`; it does not apply to `$raw` values or to the source-locale output. All target outputs are inspected even with `--locales`, so a run for one locale sees a plural written in another.

```ts
output: { pipePlurals: 'cldr', countVariables: ['count', 'n', 'total'] }
```

A display-only count label stays one form: a value whose count placeholders all stand in the parentheses at its end (`Loans ({count})`, `Loans ({count}):`, `Loans ({count}).`, `Results ({count}/{total})`) or after its last colon (`Loans: {count}`, `Loans: {count}.`), with no words in that part. Only a final `:` or `.` may follow the parentheses; `Loans ({count})!` or `Loans ({count}) today.` is no label (add `$countMessage: false` if it should stay one form). Such a label shows the number and nothing in it changes with the count. As a count message it would get plural forms, and in languages whose `one` form may omit the count (see above) it could render `Loan` for 1, without the number. `Cart ({count} items)`, `{count} items` and `Shelf {n}` stay count messages. An existing target with plural forms is no count hint for such a label.

`$countMessage` overrides the rule for a one-form value: `false` keeps it one form (for example an index such as `Shelf {n}`), `true` makes it a count message although the rule would not (for example a label whose words change with the count in a target language, or a value without a count placeholder). `$countMessage: false` on a value with plural forms is a source error.

After upgrading to 0.8.5, an existing target with plural forms of a value that is now a label is `MESSAGE_FORMS_INVALID`. A machine translation is rewritten as one form by the next `translate`. A protected target (adopted or hand-written) stays as it is and stays invalid until you choose: `translate --human-edits replace --keys <key>` replaces it with one form, or `$countMessage: true` on the source key keeps its plural forms valid.

```json
{
  "library": {
    "shelf": { "$value": "Shelf {n}", "$countMessage": false },
    "renewals": { "$value": "Renewals ({count})", "$countMessage": true }
  }
}
```

The provider must supply the target set; equal forms may collapse to one wording. A structurally valid one-form value alone does not prove expansion was fulfilled. Matching `count` state or explicit adoption records that acceptance. Missing mode never expands a present value; protected human/baseline and hand-written values also retain their policy. Status exposes `countPending` for ordinary locales.

A stray pipe does not establish count intent: a target with another number of forms (for example two forms in a three-form locale) stays a form error, and the diagnostic names the locale and both counts. Adding or removing the target plural set changes the input of every locale of that key, so the other locales become stale on the next run. When no target holds a full plural set any more (for example every target is a valid one-form value), the key is no longer a count message: lock count memory is not a signal, so all locales of the key become stale again and are translated as one-form messages. A count used only by application code cannot be inferred when there is no placeholder, plural source or full target set; use structured source forms or `countVariables`. No source-code extraction is performed. To remove old count intent, change source and outputs deliberately and rebuild their accepted state; do not edit internal lock fields as a routine migration.

QA reads the count flag and the expected forms from the runtime group, like the write gate, so it accepts a collapsed count value of a one-form, multi-form or structured source structurally while completeness can remain unresolved. Review corrections may use a supported single `other` wording for every count; category validation still rejects unrelated unknown forms. Wrong partial plural sets remain invalid. `$raw` skips translation but still passes runtime syntax and layout safety.

#### Edge whitespace in plural forms

vue-i18n trims the whitespace around the `|` separator, so `"Anhang: | Anhänge: "` renders `"Anhang:"` for the first form. For `vue-i18n` and `nuxt-i18n`, Lexaflow gives every written form the edge spaces of the source form it renders. Those come from each structured member (`$one: "Anhang: "`), from the whole value of a one-form source, or from a pipe source: its outer ends, and a `{' '}` literal written at an inner form edge. Spaces at an inner edge are written as a literal (`"Attachment:{' '} | Attachments: "`); the outer ends of the message stay plain, and a message without edge spaces is written as before. The source-locale output of a one-form source is the source value itself, also for count messages. Literal checks treat `{' '}` and a plain space as equal, so a hand-written target is accepted either way. Where the source form has an edge space and a target writes it as plain spaces next to `|`, vue-i18n trims it; this is reported as a `MESSAGE_EDGE_WHITESPACE` warning in `validate`, `status` and `qa`. The warning names the key, the locale and the form; the `validate` text line prints them as `[en] … (form 0)`. Spaces next to `|` where the source has no edge are not reported. Lexaflow does not rewrite a protected value for this. Inside a pipe source, write an inner edge space as `{' '}` yourself.

Upgrading does not repair values written before this version. A machine-made value with plain edge spaces is not stale: it keeps rendering trimmed and gets the warning. Refresh such keys deliberately and scoped, for example `lexaflow translate --mode incremental --keys 'demo.section.item' --force`. A protected value stays as it is unless you also pass `--human-edits replace` (or `--include-adopted` for an adopted value).

#### Decimal plural forms

With `output.pluralDecimals: 'cldr'`, decimal-only categories receive their own forms. Czech, Slovak, Polish, and Russian commonly use `one | few | many | other`; explicit `pluralForms` still overrides the list. Configure the browser helper with the same profile:

```ts
// lexaflow.config.ts
output: { pipePlurals: 'cldr', pluralDecimals: 'cldr' }

// i18n.config.ts
import { pluralRulesFor } from '@bosdev/lexaflow-library/plural-rules'

export default defineI18nConfig(() => ({
  pluralRules: pluralRulesFor(['cs', 'pl', 'ru', 'sk'], undefined, { mode: 'cldr', decimals: 'cldr' }),
}))
```

Polish `{count} plik | {count} pliki | {count} plików | {count} pliku` then selects the second form for 2, third for 5, and fourth for 1.5. Changing render profiles changes v8 input freshness; update runtime rules and artifacts together, inspect status, and deliberately refresh or adopt protected wording.

Vue syntax protection preserves placeholders, literal interpolations, and linked messages such as `@:common.date-format`. An emitter can restore plain-text `@` as `{'@'}`. Malformed syntax, changed token multiplicity, and altered literals or links are refused by the shared gate. `validation.htmlMessages` defaults to rejection for Nuxt and allowance with a diagnostic for Vue; explicit HTML allowance must match the application's compiler settings. Static missing-link/cycle diagnostics are advisory because source globs cannot prove loaded namespaces, local/root scope, lazy loading, or the full Vue fallback chain. `validation.linkFallbackLocales` supplies analysis hints only.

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
| `plural-forms` | warning | vue-i18n and nuxt-i18n, a value with two or more `|` forms: a form has fewer sentences than another form, its text is shorter than `qa.pluralForms.minLengthRatio` (default 0.4) of the longest form, or its placeholders differ from the other forms. A form whose category matches exactly one integer (`one` in English or Czech, a leading `zero`, `two` in Arabic; not `one` in Russian, which also covers 21) may leave out the count and be short. Checked only when the number of forms is right. Differences the source's own forms show (a pipe between two alternative texts, a dash as the zero form) are not reported. With `'cldr'`, a locale whose app uses vue-i18n's default 2-form rule (first form for 1, second for 0 and 2 or more) gets findings on a correct first form that leaves out the count (French `1 parapluie | {count} parapluies`, since CLDR `one` covers 0 and 1 there); lower the check for that locale with `qa.severity: { 'plural-forms': { fr: 'info' } }` |
| `max-length` | error | The output is longer than the source's `$maxLength` |
| `empty` | error | The output is empty |
| `glossary` | warning | A source value contains an `ai.glossary` term for the locale, but the output does not contain its translation. A key inside a longer key that matches the same text does not count there ([Overlapping glossary keys](#overlapping-glossary-keys)). Case-insensitive, whole words; each word of the translation may end differently, with limits per language group of the target locale. By default, words of five or more letters may lose up to two final letters (the stem keeps at least four), and any word may then carry up to three more letters. German (de) keeps the whole word and takes only case and plural endings (`-e`, `-en`, `-n`, `-s`, `-es`, `-er`, `-ern`, `-nen`, `-ns`, `-ens`), so `Kerbe` matches `Kerben` but not `Kerbung` or `Kerbholz`. Slavic languages (cs, sk, pl, ru, uk, bg, hr, sr, sl) may carry up to four more letters and drop a vowel before the final consonant (`hrnek` matches `hrnku`, `pytel` matches `pytle`; `kočka` does not match `kočár`). Agglutinative languages (tr, fi, hu, et) may carry up to eight more letters (`kitaplık` matches `kitaplıktan`). Words of three letters or fewer take up to three more letters in every language except German (`fox` matches `foxes`). So plurals and case endings count (`manzana` matches `Manzanas`, `mesa redonda` matches `mesas redondas`, `chata` matches `chatě`, `лодка` matches `лодки`). Changes inside the stem, such as `pes` to `psa`, are still reported |
| `unchanged` | warning | The output equals the source, for values with at least four letters. Ranked by evidence, see [Unchanged values](#unchanged-values) |
| `length` | info | Output to source length ratio outside 0.3 to 3, for sources of 10 or more characters |
| `capitalization` | warning | The output starts with an upper case letter where the source starts lower case, or the other way round. Values that start with a placeholder, an abbreviation (`ABC`, `XL`) or a code with a digit (`X200`), and scripts without case are skipped |
| `leftover` | info | The output still contains words of the source language, see [Source-language leftovers](#source-language-leftovers) |
| `inconsistent` | info | The same source text has a majority translation in the locale and this value differs from it, see [Inconsistent translations](#inconsistent-translations) |
| `encoding` | warning | Mis-decoded text: C1 control characters (U+0080 to U+009F), the replacement character U+FFFD, or 2 to 4 adjacent characters that, written back with a single-byte code page (Windows-1252, Windows-1250, ISO-8859-2, Windows-1251, Windows-1253, ISO-8859-7, Mac Roman, Mac Central European), are the UTF-8 bytes of one letter or typographic punctuation mark (`Ã¶` for `ö`, `ĂŠ` for `é`, `Γ©` for `é`, `â€™` for `’`, `Р¶СѓРє` for `жук`, `√©` for `é`, `ńĪ` for `ı`). The letter must be a Latin letter or a letter of the target language's alphabet. Cyrillic and Greek words contain such pairs by chance (Ukrainian `Рік`: `Рі` is `г` read as Windows-1251), so a pair of the locale's own code page counts only after a lower-case letter (`приРІет`) or next to another pair, in both cases only when led like a mis-decoded letter (`Р` or `С` in Cyrillic, `Ξ` or `Ο` in Greek; a unit such as `кВ` before `»` is not flagged), with three or more characters, or, in Cyrillic, when the value has two pairs led by `Р` or `С` whose second character is not a letter of the alphabet, a no-break space, a soft hyphen or `®` `™` `©`, one of them not a quote or dash; `«СССР»`, `Рівень` and `ПРІОРИТЕТ` are not flagged. Romanian `Ă` before closing punctuation (`…`, `’`, `”`, `»`) is a letter, and in `ro` a sequence led by `Ă` (before a no-break space, a soft hyphen or a cedilla `ş`) counts only after a lower-case letter. Not reported when the source has a mis-decoded sequence too. Not found: text that lost bytes on the way (a single stray `È` or `Ä` left inside a word), since there is nothing to write back, and in Cyrillic and Greek locales a single garbled letter at the start of a word (also in an all-caps word), which looks like a real word. Rare correct all-caps words are reported (for example a Ukrainian caps word with the `РІ` pair twice in a row, or one ending in `-РІС` glued to a dash); they are not rejected when written, and can be confirmed with `lexaflow review`. A model answer rejected for mis-decoded characters is first repaired: each sequence that, written back with Windows-1252 (also Latin-1), Windows-1250 or ISO-8859-2, is the UTF-8 of one letter or mark is turned back into it, and a plain space after a lead character stands for a lost no-break space byte (`Ă ` for `à`). Correct characters next to them stay. The repaired answer is kept only if it passes every check; otherwise it is retried. A sequence is repaired only when Windows-1252 (also Latin-1), Windows-1250 and ISO-8859-2, as far as each can write it, all read the same character: `Ă©` is `é` in both Central European pages, but `ĂŠ` is `Ê` in one and `é` in the other, so it is never repaired. Other Latin code pages (ISO-8859-3, -4, -10, -13, -14, -15, -16, Windows-1254, -1257, -1258, Mac Roman, Mac Central European) are never repaired through, but a sequence one of them reads as another letter of the target language is left alone (`ÃŠ` is `Ê` in Windows-1252 and `æ` in ISO-8859-15). The repaired character must be a letter of the target language's alphabet or a typographic mark, and must fit its word's case (no lower-case letter inside capitals, no capital after a lower-case letter); for a language whose alphabet is not known, nothing is repaired. The repair is all or nothing per value: if anything that could still be a mis-decoded sequence is left in the answer or the result, the value is retried instead. Never repaired, so such an answer is retried as before: a sequence whose characters are all letters of the target language's own alphabet (Slovak `PÄŤ`), a sequence that would put a lower-case letter between upper-case letters (`DEVč`), and in `ro` and `vi` an `Ă` before a space, no-break space, soft hyphen, dash or letter. Where the alphabet is not known, every letter counts as its own. The summary prints `Repaired encoding <locale>: N` |
| `alphabet` | warning | Letters outside the target language's alphabet inside a word: a look-alike from another Unicode block (`StraƟe` with U+019F for `ß`) or a garble no single code page explains (`maÃŪtre` for `maître`). ASCII and Latin-1 letters (`é`, `ñ`, `ø`, `ß`) are accepted in every Latin, Cyrillic and Greek locale for names and loanwords; letters beyond them must belong to the language (`ł` in `pl`, `ř` in `cs`, `ğ` in `tr`, `ș` in `ro`; in Cyrillic locales Russian letters plus the language's own, such as `ї` in `uk`). Letters of that base which a language or region does not write are reported too, since they mark a sibling language: `ы`, `э`, `ъ`, `ё` in `uk`, `ы`, `э`, `ё` in `bg`, `и`, `щ`, `ъ` in `be`, the Russian-only letters in `sr` and `mk`, and `ß` in `de-CH` and `de-LI`. Letters of other scripts are left to `script`. Only locales whose alphabet is known are checked (most European Latin-script languages, `ru`, `uk`, `be`, `bg`, `sr`, `mk`, `kk`, `ky`, `mn`, `tg`, `el`); `vi` and other locales are not. A word that the source contains or that is a `qa.alphabet.allow` entry is not reported, and a letter inside any entry is allowed, so a name such as `Dvořák` in a German value is reported only when the source does not contain it; an inflected form (`Dvořáks`) is not a word of the source, so add the name to `qa.alphabet.allow`, which allows its letters in every word. Not reported when the value already has an `encoding` finding. Never rejected when written; it flags the value for the [flagged review pass](#reviewing-only-flagged-items) |
| `quotes` | warning | Unpaired double quotes: the value has an odd number of double quote marks (`"` `“` `”` `„` `«` `»`, counted together, since a localisation may swap one kind for another) where the source has an even number, for example a stray quote at the end (`Ouvrages empruntés"`). A quote between two letters is part of a word (Hebrew `צה"ל`) and not counted; a source with an odd number is not checked. A bare inch or quote mark in a value whose source has none (`12"` added to a size) is reported too, by design; set `qa.severity.quotes: 'off'` if your values use it. New model output with unpaired quotes is retried. The check is not part of the review policy hash unless its severity is changed, so review memory recorded before 0.8.8 stays valid |
| `invisible` | warning | Zero-width characters the source does not have: U+200B (zero-width space), U+FEFF (byte order mark) and U+2060 (word joiner) in any locale, U+200C and U+200D (zero-width non-joiner and joiner) only in Latin, Cyrillic and Greek locales, since Arabic-script and Indic languages need them in their spelling. In new model output, U+200B, U+FEFF and U+2060 are removed without a retry (unless the source has them), and a joiner the check reports is retried. Like `quotes`, the check joins the review policy hash only at a severity other than its default |
| `script` | warning | Letters of a script the target locale does not use, by the locale's script (`Intl.Locale` maximized: `ja` is Han, Hiragana and Katakana, `ko` is Hangul and Han, `zh` is Han; Latin letters are allowed everywhere), such as `保存` in a Czech value or a Cyrillic `а` in `cаfé`; and words that mix Latin and Cyrillic letters (`Пpивет` with a Latin `p`). Placeholders and literals are skipped, and a word that the source contains or that is a `qa.script.allow` entry is not reported. A Latin `x` between Cyrillic dimension letters (`ЛxМxН`) is reported; add such words to `qa.script.allow`. The script comes from the locale code, so a locale whose app uses another script than the default (`uz`, which defaults to Latin; plain `sr` in an app written in Latin; `zh-TW` text with Bopomofo) or a Greek letter as a unit sign is reported, and rejected when written, until the locale code has the script subtag (`sr-Latn`, `uz-Cyrl`) or `qa.script.allow` has the letters |
| `uxxxx`, `control`, `entity` | warning | Escaped code points (`\u00e9`), control characters and HTML entities (`&amp;`) the source does not have |
| `artefact`, `duplicate`, `truncation` | info | Answer artefacts the source does not have (markdown, a label before the translation, wrapping quotes, a note in parentheses), a repeated word or the whole text given twice, and a value that ends mid-sentence where the source ends with a full stop |

Severities are `error`, `warning` and `info`. `info` findings are listed but never fail a run.

Values without output are counted but not linguistically checked (`status` reports them). `$raw` skips linguistic QA, but structural syntax/layout validation still applies. The text output starts with a summary of finding counts per locale and check, then lists at most 20 findings per check (`--limit <n>` changes the number, `--all` lists every finding):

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
1 errors, 28 warnings, 78 info
```

With `leftover` findings, the summary is followed by the ten most frequent leftover words. Inflected forms count as one word (`Lieferung` and `Lieferungen`), shown as first seen:

```text
Most frequent leftover words (add a glossary term or a qa.leftover.ignore entry):
  word       findings  locales
  Lieferung        31  es, fr, it
  Gabel             9  fr
```

One word behind many findings is usually a missing glossary term: add it to `ai.glossary` so the next translation uses it (and `lexaflow review` can repair the existing values), or to `qa.leftover.ignore` when the word is correct in those languages. With `--baseline`, the list counts only new findings.

`--json` retains `{ findings, checked, missing, errors, warnings, infos, reviewed, leftoverWords }` and adds `diagnostics` with every finding; each finding has `locale`, `namespace`, `key`, `id` (portable runtime GroupId), `check`, `severity`, `message`, `source` and `target`, `leftover` findings also have `words`, and findings accepted by review have `reviewed: true`. `leftoverWords` lists every word as `{ word, findings, locales }`, sorted like the text list. For example, rerun the keys with glossary warnings:

```sh
pnpm exec lexaflow qa --locales es --json | jq -r '[.findings[] | select(.check == "glossary") | .key] | unique | join(",")'
```

The command exits with 1 when there are errors and 0 when there are only warnings.

Findings that `lexaflow review` already accepted (see [Review memory](#review-memory)) are hidden: they are not listed, not counted in `errors`, `warnings` and `infos`, and never fail `--baseline` or `--since`. `--include-reviewed` lists them in terminal output again; JSON retains their count in `reviewed`. This applies only to warnings and infos of the reviewed checks (`glossary`, `unchanged`, `length`, `capitalization`, `encoding`, `script`, `alphabet`, `leftover`, `inconsistent`, `plural-forms`) whose check the reviewer accepted for the same whole value, current input, and guidance/QA policy. Errors are never hidden. `--json` always contains them, with `reviewed: true`, and counts them in `reviewed`.

A baseline lets CI fail only on new findings. `--write-baseline <file>` writes one line per finding (locale, check, a hash of the output value and the GroupId, tab separated, sorted), so the file diffs well in git. `--baseline <file>` then hides the known findings and exits with 1 when a new error or warning appears. A changed output value counts as new. Write the baseline again after you fixed or accepted findings. `--write-baseline` writes the requested baseline before comparison and suppresses ordinary finding failures for that run. Structural error diagnostics still fail, even with a baseline written or loaded from the same path. With `--json` and `--baseline`, the output has an extra `newFindings` array next to the full `findings`.

`--since <git-ref>` gates on changed values without a baseline file. For every output file of the checked locales, `qa` reads the file as it was at the ref (`git show <ref>:<path>`) and keeps only findings whose value is new or differs from the value at the ref. A key that did not exist at the ref, or an output file that did not exist, counts as changed. All checks still run on every value (the `leftover` word set needs them); only the list and the exit code are filtered. As with `--baseline`, the command exits with 1 when a kept finding is an error or a warning, and the summary says how many older findings are not shown. `--json` adds `since` and `newFindings`. Ordinary findings on unchanged values are filtered, but structural error diagnostics still fail. Baseline, since-ref, and review acceptance never waive mandatory syntax/token/layout safety.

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
  alphabet: { allow: { de: ['Dvořák'], '*': ['ł'] } },
},
```

A severity can also be set per target locale, with `'*'` for the other locales; a locale without an entry and without `'*'` keeps the default:

```ts
qa: {
  severity: { 'plural-forms': { '*': 'warning', fr: 'info' }, quotes: { ja: 'off' } },
},
```

The per-locale value applies everywhere a severity does: in `qa`, in the checks of a fresh translation, in the `review` selection and in the flagged review pass. Changing it for one locale invalidates review acceptance only for that locale.

`script.allow` holds words and letters: a word that equals an entry is not reported, and a letter of a foreign script that occurs in any entry is allowed, so `'α'` allows the Greek letter alone and in words. `alphabet.allow` works the same way for the `alphabet` check: `'ł'` allows the letter in any word.

`unchangedAllowlist`, `leftover.ignore`, `script.allow` and `alphabet.allow` take a plain list for every target locale, or a map with `'*'` for every locale plus lists per target locale. A value that stays the same in some languages but must be translated in others goes under those locales only:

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

QA runtime depends on catalog size and execution environment; the compatibility fixtures retain the performance checks separately from linguistic results.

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

1. Structural errors (`placeholders`, `literal`, `pipe-plurals`, `max-length`, `empty`): repair and adopt intentional human wording, or deliberately use scoped `translate --mode incremental --force --keys <pattern>`. Force preserves human/baseline values unless replacement is explicit.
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
| `--max-cost <usd>` | Estimated list-price admission threshold; `translation.maxCost` applies without it |
| `--recheck` | Ignore the [review memory](#review-memory) and send values an earlier review accepted |
| `--min-severity <info\|warning>` | Lowest severity to send (default `info`: named checks and `leftover` from `info`, the others from `warning`); `warning` sends only warnings and errors |
| `--json` | Print the result as JSON: the counts below per locale, usage or estimate, and `correctedIds` per locale |
| `--non-interactive` | Accepted for scripts; `review` never prompts |

What is sent:

- Findings of `glossary`, `unchanged`, `length`, `capitalization`, `encoding`, `quotes`, `invisible`, `script`, `alphabet`, `inconsistent` and `plural-forms` with severity `warning` or `error`, and `leftover` findings at any severity except `off` (as in the [flagged review pass](#reviewing-only-flagged-items)).
- `info` findings of the other checks only when the check is named with `--checks`: `--checks inconsistent` sends the `inconsistent` findings at their default `info`, `--checks unchanged` also sends values that most other locales keep unchanged (international words), and `--checks length` sends `length` findings at their default `info`. A default run stays focused on likely errors; raise `qa.severity.inconsistent` to `warning` to include `inconsistent` in every run.
- `--min-severity warning` sends only findings of severity `warning` or `error`, also for named checks and for `leftover`. `review --checks unchanged --min-severity warning` reviews the likely untranslated values without the international words.
- Values with a `placeholders`, `literal` or `pipe-plurals` finding are never sent: review cannot repair them safely. Rerun them with `translate --force --keys`. They are counted as `structural`, as are values whose placeholders do not match the source.
- Never values of a [hand-written locale](#hand-written-locales); they are counted as `handWritten`.
- Only current, structurally safe, unprotected groups: the target lock state must match current input and the whole observed value. Pending groups, drift, and human/baseline/adopted values are skipped and counted. Preserve mode leaves these unresolved until deliberate acceptance or replacement; translation does not automatically overwrite them.

The review model gets the flagged review prompt whatever `ai.review` is set to: a flag can be a false positive, and only what a real flag points to may change. Values with the same source and context but different existing translations are reviewed as separate items. Corrections preserve placeholder multiplicity, literals, linked messages and required plural forms. Only runtime-proven singleton count slots may omit their count token; a collapsed wording for every count retains it. Invalid or source-echoing corrections are dropped and the old value stays. Placeholders keep their place also when the existing value orders them differently from the source.

The built-in AI protocol explicitly confirms unchanged IDs. Missing, duplicate or conflicting response IDs never create acceptance, and truncated/refused/interrupted responses are withheld even when their JSON looks complete. If you inject a custom model, return both `corrections` and `confirmedIds`, with every requested review ID appearing exactly once across those lists.

A correction is written to the output file, and the lock gets the hash of the new value, so `translate --check` stays at 0 pending and the next `translate` does not translate the value again. Files without a correction are not written.

The report lists per locale the values with findings, reviewed, corrected, unchanged, dropped corrections and failed values, and the skipped counts (`adopted`, `pending`, `drifted`, `structural`, and `reviewed` for values the [review memory](#review-memory) skips), followed by the usage table. `engine.review()` and `--json` return the same fields, plus `toReview` (values left after the skips) and `notSent` (values of `toReview` not sent because the run stopped). `reviewed` counts only values that were sent: it is 0 with `--dry`, after a stop before sending, and for locales a stop never reached.

### Review memory

The lock remembers what the reviewer accepted, so a second `review` run does not send the same values again. Per group and locale, target `reviewed` state stores a whole-value hash, policy hash, and accepted checks; the target input hash must also match current input. A value the reviewer left unchanged gets the checks of the flags it was sent with. A corrected value gets the checks that still find something in the corrected text. Values whose correction was dropped, values in a failed request and values not sent get no entry. A later review of the same value adds its checks, so `review --checks unchanged` followed by `review --checks glossary` accepts both; a review of a changed value replaces the entry. With `--baseline`, only the checks that were sent are accepted.

The next `review` skips a value when the reviewer already accepted every selected check for the current value, and counts it as `skipped.reviewed`. Otherwise it sends only the flags of the checks that are not accepted yet. A hand edit, a new finding of another check (for example after a glossary change or a stricter `qa.severity`), a changed source or a different new translation makes the value eligible again. `--recheck` ignores the memory and sends every flag, and a dry run reads it but writes nothing.

The flagged review in `translate` (`review: 'flagged'`) uses the same memory: it does not send flags the reviewer already accepted for the new translation, and it writes what the reviewer confirms or corrects. So a value it flagged and confirmed does not fail `qa --since` afterwards. `qa` hides warnings the reviewer accepted, see [Checking the output](#checking-the-output).

Use `review --recheck` to bypass valid acceptance for selected QA findings. Guidance/QA policy changes invalidate relevant v8 acceptance automatically without scheduling translation. Unflagged values still need deliberate scoped force for a style refresh.

When to use which:

- `review` for values that `qa` flags: a glossary term, a word left in the source language, wrong capitalization. Good values stay byte-identical.
- `translate --force --keys <pattern>` for structural problems (placeholders, plural forms) or when you want new translations of a whole area. It translates from scratch and rewords values that were fine.

Cost: one review request per `batchSize` reviewed values with the review model (`ai.reviewModel`, else `ai.model`). Requests, including failed attempts, can incur charges. `--dry` reports the exact number of values a run would send (`toReview`); the cost is an estimate from the real payload. A stronger review model costs more per value but sends far fewer values than a forced retranslation. The run stops before sending when the estimate exceeds the cap (exit code 4); a cap reached during the run keeps the corrections written so far. Only the `ai` adapter can review; with `deepl` the command exits with code 2.

## Namespaces and file layout

Each source file is one namespace. Runtime GroupIds carry namespace and typed key path, for example `["shop",["cart","title"]]`, so one lock file serves every namespace of a config. Namespace names do not automatically become Vue message prefixes.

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

Namespace changes also change GroupIds. For supported v8 input locks, merge complete states under explicit replacement namespaces:

```sh
pnpm exec lexaflow lock merge i18n/main.lock.json= i18n/admin.lock.json=admin i18n/shop.lock.json=shop --dry
pnpm exec lexaflow lock merge i18n/main.lock.json= i18n/admin.lock.json=admin i18n/shop.lock.json=shop
```

Each source should contain one intended namespace; remapping several source namespaces to the same destination can conflict. Existing destination states are kept and conflicts reported. No-op merges leave bytes and revision unchanged. Merge never converts v6/v7 state or combines fields from incompatible target fingerprints.

Alternatively, inspect current output and explicitly adopt it under the new config. That accepts current wording for current input and loses historical provenance. Keep a matched local snapshot until validation is complete; follow the [migration guide](docs/migration.md) for legacy rebuilds rather than deleting old configs or locks.

## Library use

The library exposes the same selection and ownership policy as the CLI:

```ts
import { createEngine, loadLexaflowConfig } from '@bosdev/lexaflow-library'

const projectRoot = process.cwd()
const config = await loadLexaflowConfig({ cwd: projectRoot, requireAiProvider: false })
const engine = createEngine(config)
const plan = await engine.translate({ locales: ['en'], mode: 'missing', check: true })
```

An explicit `createEngine(config, { cwd: projectRoot })` wins over the loader's project root. Otherwise a config retaining loader provenance uses that root; other input resolves from the process working directory. The loader-to-engine chain preserves provider-specific defaults and deferred credentials while honoring explicit config edits. Offline/no-work operations do not construct a provider. `validate`, `status`, `qa`, `adopt`, `review`, `suggestGlossary`, `mergeLocks`, `watch`, and `stopWatch` remain engine methods.

`await engine.watch(options)` returns a `WatchSession` once the filesystem watcher is ready. Await `session.closed` to observe its lifetime and background errors. Both `await session.stop()` and `await engine.stopWatch()` wait for cleanup; stopping an inactive watcher is safe. Normal stop resolves `closed`, while a fatal background error or deadline rejects it. Watch starts without translating existing files; source add, change and unlink events trigger serialized, debounced cycles with the original options, signal and deadline. Repeated starts reuse the active session and its original options.

Translation and review accept `signal`, an absolute epoch-millisecond `deadlineAt`, and a positive `shutdownTimeoutMs` with a 10000 ms default. The same deadline applies to readiness, queues, requests and retries. Stops preserve completed work and leave unfinished work pending. The CLI handles SIGINT, SIGTERM and SIGHUP (see [Exit codes](#exit-codes)). The library's `watch()` installs no signal handlers unless you pass `handleSignals: true`. Watch commands remain active until the session closes. DeepL's SDK has no native abort option; cancellation stops waiting and prevents further requests, but cannot retract an HTTP request already sent.

## Nuxt module

Install the module and library:

```sh
pnpm add -D @bosdev/lexaflow-nuxt @bosdev/lexaflow-library
```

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

Set `watchOnDev: true` to watch source edits during development, or `translateOnBuild: true` to translate before production builds. Successful translation permits the build; unresolved selected messages, provider failures, cancellation, deadlines and quota or budget stops fail it. Completed translations remain saved. Watch startup waits for readiness, and `nuxt.close()` awaits cleanup of queued and active work. Background failures produce one safe diagnostic per session.

The tested Nuxt 4.5.1 CLI uses `@nuxt/cli` 3.37.0 and Listhen 1.10.1, whose SIGINT/SIGTERM handlers exit without awaiting Nuxt close hooks. An OS stop of stock `nuxt dev` can therefore interrupt active watch work. When managing Nuxt programmatically, await `nuxt.close()` before terminating the process.

Relative source, output and lock paths resolve from the Nuxt project root, even when the caller runs elsewhere. The module does not discover `lexaflow.config.ts`; import a shared configuration object into both that file and the Nuxt `lexaflow` options to keep CLI and module settings aligned.

## Release validation

Installed-package tests cover ESM/CJS exports and declarations, CLI JSON/exit behavior, Nuxt builds and SSR, browser hydration, lazy resources, watch shutdown and both missing-only CI recipes. Exact minimum checks use Node 22.22.0 and 24.11.0 alongside Node 26. The pinned Nuxt consumer uses Nuxt 4.5.1, Nuxt i18n 10.2.3, Vue 3.5.40 and Vue i18n/compiler 11.1.11; a separate Vue 3.5.45/i18n 11.4.20 profile is also tested.

An actual Anthropic API run produced 72 sample candidates across EN, PL and JA, all passing both runtime profiles. Runtime validity does not establish language quality. Independent linguistic judging and complete Claude/Codex live validation remain incomplete, so subscription providers remain experimental. Controlled SDK/native tests establish specific startup and cleanup behavior, not compatibility with every vendor setting or quota.

The corrected live-validation pricing guards have fake-transport coverage but have not been rerun with paid traffic. There is no complete live competitor comparison or general translation-quality guarantee in this release.

## Privacy

lexaflow sends source strings and prompt context to the selected provider. API keys are not logged. With `claude-code` or `codex`, the content goes to Anthropic or OpenAI under your own subscription's terms; see [Subscription providers](#subscription-providers-experimental). Google may use content submitted through the Gemini free tier to improve its products. Use a paid tier key for confidential strings and set `tier: 'paid'` so rate limits and billed-cost reports match it.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Success |
| 1 | The work failed: pending or failed values, provider errors, deadline exceeded, conflicts, recovery, `qa` errors, a failed write (`WRITE_FAILED`), a `fatal` stop (for example a missing review model), partial review, adopt, merge or import, internal errors |
| 2 | Invalid config/options/source/output, unsupported or invalid lock, unresolved required environment reference, invalid budget, missing provider/key, subscription setup failure, or a recorded Message Batch that needs `--batch`, `--batch-adopt` or `--batch-discard` |
| 3 | Only `--check` (or `--ci`): unresolved work was found |
| 4 | Run stopped by quota, plan limit, or budget, including an estimate over budget or missing price data with a cap, or by `--batch-timeout` while the batch still runs |
| 129, 130, 143 | Stopped by SIGHUP, SIGINT (also a cancelled provider picker) or SIGTERM |

On the first signal, translate, review and recover stop gracefully and keep finished work; a second signal exits at once. Read-only commands exit at once; adopt, merge, import, qa and `glossary suggest` finish their write first.

A write interrupted by a crash or a hard kill leaves a transaction journal. The next command refuses to run with `RECOVERY_REQUIRED`. `lexaflow recover --dry-run` shows the journal and its files; `lexaflow recover` finishes or rolls back the write (`--json` for one result object).

Dry pending work alone is not failure. Missing-only success does not certify existing values as valid or fresh; run QA separately. Status is descriptive and exits successfully despite missing or stale values. Validate is lock-independent and exits 2 for invalid source/config/present-output structure. Cancellation and deadline results retain partial counters; pre-result stops use safe `CANCELLED` or `DEADLINE_EXCEEDED` errors. Watch shutdown cancels queued work and awaits active requests and watcher cleanup; subscription process limits are described above.

`--json` emits one result object on stdout for translate, status, QA, review, adopt, validate, import, and lock merge. Logs go to stderr. A fatal pre-result failure, including unknown flags or malformed config, emits one object such as:

```json
{"error":{"code":"INVALID_OPTIONS","message":"Unknown command option."}}
```

Validate issues carry `rule`, `key` and `message`. A diagnostic for a present target value also carries `locale`, `file` (relative to the working directory) and, when it concerns one plural form, `form` (zero-based). The text output prints the locale after the rule: `[error] [MESSAGE_FORMS_INVALID] [fr] out/fr.json:demo.section.item: ...`.

When work partially completes, the normal result carries safe errors/diagnostics and a nonzero exit; a second error object is not appended. Provider listing retains its own established shape. `--json --watch` is refused until an event protocol exists.

Runtime action/status counters and IDs now count emitted groups; provider translation requests keep source EntryIds. Translate adds `toTranslate`, `protected`, `untracked`, `invalid`, `sourceFilesWritten`, and `diagnostics`; status retains `totalKeys`/`locales` with additive counters/diagnostics. `reviewFlagged` and `batchSizeChanges` remain provider-row telemetry, not fabricated group counts. Review uses one complete runtime group per standalone request item and returns GroupIds in `correctedIds`. Consumers should tolerate additive fields and preserve unknown monetary measurements rather than treating them as zero.
