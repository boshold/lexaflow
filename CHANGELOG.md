# Changelog

## 0.8.7

### Fixed

- A count message in a locale whose plural rule uses fewer categories than CLDR lists for the language was often answered with the extra category too: `many` for a Spanish `one | other` rule or `few` for a Romanian `one | other` rule. The form check rejected that and each item went to a paid retry. The response schema of such a request now allows only the listed categories, and the request carries a rule that names them as the only ones. The review schema also keeps `other`, because a count-review correction may be one entry `other` for every count. Requests of locales whose rule lists every CLDR category keep their schema and payload.
- The comparison uses every CLDR category of the language, decimal-only ones included. A rule built from an integer profile therefore gets the limited schema too, for example a Czech `one | few | other` rule (CLDR also has `many`, used only for decimals) or a Polish `one | few | many` rule (CLDR also has `other`, used only for decimals).
- An answer that has every listed category plus unlisted ones is kept without the unlisted forms and without a retry; the summary counts these per locale. Review corrections repaired the same way are not counted. An answer that misses a listed category still goes to a retry. A stray category in one item no longer fails the whole response either: the answer is checked against the full category set and each item on its own.
- The CLDR plural rule now says to keep the count placeholder in every form, the one form included, and never to write a number such as 1 in its place, since a form stands for every count of its category (in some languages `one` also covers 21 and 31). An optional count omission (a form where `one` means exactly 1) stays allowed only where the language naturally says that form without the number; keeping the placeholder is the default. It may only leave out the count number or replace it with a word, keep the rest of the sentence, and not put the noun of another variable in the singular. The check is unchanged: it cannot tell a second number such as `{total}` from a name, and "One item for {name}" is a correct omission.
- When the budget stopped the flagged review of a locale in a `--batch` run after every value of it was written, the batch record was kept and its message said follow-ups were still open. Such a locale now counts as settled, so the record goes once nothing else is open, and the stop message names the flagged review and the number of items not reviewed. A stop with values still pending keeps the record as before.
- Hashes: no source, group input, lock or review policy hash changes, and no check revision. The instructions of all CLDR pipe plural configs change (count placeholder and omission rules), so their cached prefix is written once more. Requests of limited locales also change their schema and payload. A batch recorded by 0.8.6 no longer matches these requests: finish or discard it before upgrading, or they go synchronously.

## 0.8.6

### Fixed

- The estimate total of a run counted the first locale's Message Batch share and cache reads twice. `--dry --batch` showed too many batch requests and too few, even negative, synchronous follow-ups, and the cache-read total of `--dry` was one locale too high (since 0.8.4).
- The `--max-cost` check after the batch results took its expected follow-ups from that total, so it could let a run through that should have stopped before any follow-up. Total spend stayed within `--max-cost`, since every synchronous follow-up is admitted against the real spend, but such a run stopped inside a locale instead.
- A one-form display label such as `Loans ({count})` in a request with count messages was sometimes answered with all plural forms, equal to each other. That cost a retry and could leave the value pending under `--max-cost`. Equal forms of a one-form value are now kept as one form without a retry; the summary counts them per locale. Different forms still go to a retry.
- In a request that mixes one-form values with plural items, each one-form value now states `pipeForms: 1`, and the request carries a rule that such a value is one message without `|`. The instructions and the payload of requests without plural items are unchanged, so the cached prefix and source and lock hashes stay as they are. A batch recorded by 0.8.5 with such mixed requests no longer matches them: finish or discard it before upgrading, or those requests go synchronously.
- The `--dry` estimate counted the output of a one-form count message as one form, although it is answered in every plural form of the target locale. It now uses the target form count, and counts the `forms` list of plural responses.
- The `--max-cost` admission of a synchronous request counted tokens without the provider's token factors that the dry estimate applies (Anthropic), and compared that input with the scaled cached prefix. It now uses the same factors, and counts count messages in all their forms, so a run no longer goes past `--max-cost` by the difference. The scaled estimates also feed the rate limiter, so Anthropic requests reserve more tokens until their measured usage arrives.
- After a budget stop, the kept batch record said its results were paid but not written yet, also when they were applied and only their synchronous follow-ups were open. It now says so, and that a rerun with `--batch` finishes them without submitting again.

## 0.8.5

### Added

- `$countMessage` source hint (`true` or `false`): decides whether a one-form value is a count message, for example `false` for an index such as `Shelf {n}`. `$countMessage: false` on a value with plural forms is a source error. See [Count messages](README.md#count-messages).
- `ai.reviewFlaggedShare` (0 to 1, default `0.02`): the share of flagged items the `--dry` estimate assumes for `review: 'flagged'`.
- Message Batches for Anthropic: `ai.batch: true` or `translate --batch` sends the first request of every batch of all locales as one Message Batch at half price, without a cache marker. Results take minutes to hours (at most 24). Errored and expired requests and all follow-ups (echo, verify and plural retries, review) go the usual synchronous way. The batch is recorded in `.lexaflow-batch.json` next to the lock before it is submitted, so a crash, Ctrl-C or `--batch-timeout` never submits it twice: the next `--batch` run resumes it. `--batch-cancel`, `--batch-discard`, `--batch-discard-pending` and `--batch-adopt <id>` handle a recorded batch (a batch whose id was lost is cancelled only with `--batch-adopt`); expired results (after 29 days) stop the run instead of submitting again; a run without `--batch` stops while one is recorded. `--max-cost` checks the batch estimate before submitting and the real batch cost plus the expected follow-ups after the results. `--dry --batch` shows the batch share and the follow-ups. See [Message Batches](README.md#message-batches-anthropic).

### Changed

- Display-only count labels stay one form: a one-form value whose count placeholders all stand in the parentheses at its end (`Loans ({count})`, also followed by `:` or `.`) or after its last colon (`Loans: {count}`), with no words in that part, is no count message any more. As a count message such a label got plural forms, and in languages whose `one` form may omit the count it rendered without the number for 1. An existing target with plural forms is no count hint for such a label.
- Items that fail verification are retried after the locale's batches, collected into requests of up to 10 items, each with its earlier answer and the problem found. An item that fails again continues with requests of its own until `translation.retries` is used up, so the number of attempts per item is unchanged. Echoes keep their path (smaller batches, then a single-item request with the echo hint), and `translation.failureMode: 'abort'` still retries at once.
- With `output.pipePlurals: 'cldr'` the rule on omitting count placeholders is always part of the translate and review instructions, not only for batches with such an item, so every request of a locale shares one cached prefix.
- Anthropic prompt caching: a prefix that only one planned request of a locale run uses (often the single flagged-review request) is sent without a cache marker, since its write would cost more than plain input and nothing would read it.
- The Anthropic estimate is calibrated against Claude's tokenizer, measured with Anthropic's token counting endpoint: prompt tokens 1.58 times and answer tokens 1.6 times the `o200k_base` count (was 1.08 for both), plus 300 tokens per request for the output schema (was 1,300). The cached prefix is the scaled instructions plus those 300 tokens. See [How the Anthropic estimate is calibrated](README.md#how-the-anthropic-estimate-is-calibrated).
- The estimate adds collected retries for 1 percent of the items and assumes 2 percent flagged items for `review: 'flagged'` (was 10 percent). Both change `--dry` and `--max-cost` for every provider; the token factors and the request overhead above apply to Anthropic only.
- `translation.retries: 0` fails an item at once, as before; only with at least one retry are failed items collected into a retry request.

### Upgrading from 0.8.4

- The lock format is unchanged (v8); no rebuild is needed.
- Hashes change only for display-only count labels and for values with `$countMessage` that flips their count flag. Their group input hash covers the count flag and the required forms, so every target locale of such a key becomes stale once and is translated again as one form (protected values stay as they are and are reported as outdated). Their review acceptance is reset with it. No other input hash changes; adding `$countMessage` with the value the rule already gives changes nothing.
- An existing target of such a label that has plural forms is invalid (`MESSAGE_FORMS_INVALID`; `validate`, `qa` and `translate --check` report it). A machine-translated one is rewritten as one form by the next `translate`; run it once after upgrading. A protected one (origin `baseline` from `adopt`, or `human`) is not replaced and stays invalid; the diagnostic names the two ways out: `translate --human-edits replace --keys <key>` to replace it with one form, or `$countMessage: true` on the source key to keep its plural forms. A collapsed one-form target of such a label is valid and no longer counts as pending count expansion (`countPending`).
- Instruction text changes for CLDR projects (the omission rule is always present), and retry requests carry `previousAttempt` and `problem` per item; no hash depends on either.
- Anthropic prompt caching: a prefix with no planned use or one use is sent without a cache marker (was: one use). This applies to synchronous runs too, and the estimate follows it.
- Message Batches are opt-in; without `ai.batch` or `--batch` nothing changes. Add `.lexaflow-batch.json` to `.gitignore` before the first batch run.
- `--dry` and `--max-cost` give higher Anthropic estimates than 0.8.4 (Claude counts more tokens than the old factor assumed). For every provider they add the retry allowance and give lower flagged-review estimates. Compare a run's usage summary with `--dry` before you set a cap close to it.

## 0.8.4

### Added

- Prompt caching for Anthropic: `ai.promptCache` (default `true`) marks the repeated prefix of translate and review requests (instructions and output schema) for caching. The first request of a prefix in a locale run is sent alone and the others follow once it has answered (at most 2 minutes later), so they read the cache instead of all writing it. The rate limiter leaves cache reads out, as Anthropic does for its input token limit. Prefixes below the model's minimum cacheable length are not marked. Other providers are unchanged. See [Cost and prompt caching](README.md#cost-and-prompt-caching).
- `--dry`, `--max-cost` admission and `AdapterEstimate` account for caching: one cache write per locale and prefix, then cache reads, priced at the provider's cache prices. The estimate has a `cacheReadTokens` field, and the dry table shows a `Cache read` column.

### Changed

- AI batches fill across contexts. `context` is sent per item, like the note and the example, so a batch takes up to `batchSize` items whatever their context; items with the same context stay next to each other. Before, each distinct context (and each item with context and example) got requests of its own, so projects with many `$context` strings sent many small requests. DeepL still groups by context, since its API takes one context per request.
- Review requests (`review: true`, `'flagged'`, `lexaflow review`) send each item's context and example with the item.
- Translate and review instructions add one rule: each item's context, note and example apply to that item only.

### Upgrading from 0.8.3

- The lock format is unchanged (v8); no rebuild is needed. No hash changes: `--check` reports the same pending values as before, and no value becomes stale.
- No review policy revision changes, so no review acceptance is invalidated. The instruction text changes (one added rule), but no hash depends on it.
- The request payload changes shape: the batch-level `context` field is gone and each item has its own `context`. A custom prompt or a test that reads the payload needs updating. Runs send fewer, fuller requests, so a new translation of a value can differ from one made with 0.8.3.
- The usage and estimate tables can show a `Cache read` column for Anthropic. Set `ai.promptCache: false` to send requests as before.

## 0.8.3

### Fixed

- Glossary: a longer key wins. A glossary key no longer applies where a longer key's match covers it: with `key` and `car key` as keys, "Lost car key" no longer demands the translation of `key`. A shorter key that also occurs on its own in the text still applies, and two matches that overlap without one containing the other both apply. This holds for the `glossary` check of `qa` (`checkValue`), for the entries sent with translate and review requests, and for the flags of `review: 'flagged'`. See [Overlapping glossary keys](README.md#overlapping-glossary-keys).
- Term notes: a longer glossary key that matches covers term-note matches inside it, so the note of `light` is no longer sent for "Traffic light" when `traffic light` is a glossary key.

### Upgrading from 0.8.2

- The lock format is unchanged (v8); no rebuild is needed.
- `qa` can report fewer `glossary` warnings: a shorter key inside a longer key no longer counts there. No new warnings appear.
- Requests send fewer glossary entries and term notes when keys overlap, so a new translation of such a value may differ. Give a longer glossary key a term note of its own where the shorter term's note mattered.
- The review check revision moves to 6. Review acceptance recorded before is invalidated once: warnings that `review` had accepted show up in `qa` again until they are reviewed again. No translation work is created, and no value changes.

## 0.8.2

### Added

- `encoding` also re-encodes with Mac Roman and Mac Central European, so UTF-8 read as a Mac code page is found (`Caf√©` for `Café`, `ńĪ` for `ı`). Like other certain findings, a fresh translation with such characters is rejected and retried.
- New `alphabet` qa check (warning): a letter outside the target language's alphabet inside a word, such as a look-alike from another Unicode block (`StraƟe`) or a garble no single code page explains (`maÃŪtre`). ASCII and Latin-1 letters are accepted for names and loanwords, and words of the source are not reported. Add other names to `qa.alphabet.allow`. Locales whose alphabet is not known are not checked. It is never rejected when written, but it flags the value for `review: 'flagged'`, and `review` can accept it. See the [check table](README.md#checking-the-output).

### Upgrading from 0.8.1

- The lock format is unchanged (v8); no rebuild is needed.
- The review policy now includes `qa.alphabet.allow`, and its check revision moves to 5. Review acceptance recorded before is invalidated once: warnings that `review` had accepted show up in `qa` again until they are reviewed again. No translation work is created, and no value changes.
- `qa` can report new `encoding` and `alphabet` warnings on existing values. Set `qa.severity.alphabet: 'off'` to turn the new check off.

## 0.8.1

### Added

- `adopt --origin machine` accepts present values of the listed locales as machine-made. A later source change makes them stale, and a normal `translate --mode incremental` run retranslates them without `--force`; `--mode missing`, hand edits and hand-written locales keep their protection. Without `--reset-lock` it converts recorded baselines once and keeps their recorded input, so values whose source changed since adoption are retranslated. It is refused for `handWrittenLocales`. See [Adopting machine-made locales](README.md#adopting-machine-made-locales) and the [migration guide](docs/migration.md).
- A full plural set written in a target turns a one-form source without a count variable into a count message for every target locale (CLDR pipe plurals). It needs valid message syntax and exactly the plural forms of that locale, and it flips back when no target holds such a set any more. `qa` now uses the same form expectation as the write gate, and a form count error names the locale and the accepted counts.
- The count-free singular (`"one file | {count} files"`) is accepted in 13 more languages whose CLDR `one` category selects only the integer 1: bg, ca, el, es, fi, hu, it, nb, nl, pl, ro, sv and tr.
- `validate` issues for target values carry `locale`, `file` and, for one plural form, `form`.

### Fixed

- Lock writes apply all target patches of a commit in one pass, so large projects no longer slow down quadratically while writing the lock.
- Edge spaces of plural forms survive vue-i18n's trimming next to `|`: inner edge spaces are written as `{' '}`, and the outer ends stay plain. A `{' '}` written at an inner edge of a pipe source counts as that form's edge. Plain edge spaces where the source has an edge are reported as a `MESSAGE_EDGE_WHITESPACE` warning.
- The source-locale output writes a one-form source as one form again, also for count messages.

### Upgrading from 0.8.0

- The lock format is unchanged (v8); no rebuild is needed.
- The next mutating run rewrites the source-locale output file once: one-form count messages go back to one form.
- Existing values with plain edge spaces are not repaired automatically. They keep rendering trimmed, are not stale, and get the warning. Refresh such keys deliberately, as described in [Edge whitespace in plural forms](README.md#edge-whitespace-in-plural-forms).
- `adopt --json` results gain `origins` per locale. `AdoptLocaleResult.origins` is required, so custom implementations of `GroupEngineServices.adopt` and test doubles must set it.
- `validate` text lines for target diagnostics gain `[locale]` after the rule and, for one plural form, `(form n)` after the key.
- `pluralRulesFor` routes counts near an integer (such as 1.0001) for the added languages to their CLDR category instead of the category Intl rounds to.
- Projects migrated with plain `adopt --reset-lock` can mark machine-made locales once with `adopt --locales <locales> --origin machine`.

## 0.8.0

### Breaking changes

- Replace entry-based locks with grouped lock v8. Entry-based locks are refused until explicitly backed up and rebuilt with adoption; there is no automatic converter. Follow the [migration guide](docs/migration.md) before upgrading writers and generated output.
- Default to incremental translation with human-edit preservation. `--force` alone no longer replaces protected wording; use an explicitly scoped replacement policy.
- Default Nuxt `watchOnDev` and `translateOnBuild` to false. Normal builds validate structure offline; opt in to translation and run separate CLI completeness checks.
- Resolve `engine.watch()` when the watcher is ready and return a `WatchSession` with `closed` and asynchronous `stop()` handling. Await `stopWatch()` during shutdown.
- Report unavailable usage and cost as unknown rather than zero. Raw Vue/Nuxt values must use valid message syntax, including explicit literal braces and at signs.

### Added

- Strict `--mode missing` translation preserves every present target value, including empty, stale, invalid, human-edited and untracked values. Structural errors still fail without replacing those values.
- Add recoverable local output/state transactions, writer coordination, source/output conflict checks and grouped lock merging.
- Add inactive missing-only CI recipes for DE-to-EN pull requests and DE-to-all-configured-targets dedicated runs, with partial-result artifacts and preserved failure exits.
- Add frozen installed-package, ESM/CJS declaration, Nuxt SSR/browser, lazy-loading and watch-cleanup checks, including exact Node 22.22.0 and 24.11.0 minimums and Node 26.

### Fixed

- Preserve dense arrays, typed paths and complete plural/gender groups through source parsing, output, adoption and runtime rendering; reject lossy or structurally unsafe writes.
- Validate restored message syntax, repeated placeholders, links, literals and HTML policy before committing generated output. Detect malformed raw messages even where the upstream compiler silently drops a trailing brace.
- Retain failed-attempt usage and completed work through cancellation, deadlines, quota stops and cleanup errors. Bound owned native-process shutdown and serialize watcher cycles.
- Make encoding detection consistent across supported Node versions and invalidate remembered review acceptance when relevant QA or guidance policy changes, without automatically retranslating existing wording.
- Disable nested Claude native retries while retaining the initial structured-output attempt. Subscription providers remain experimental.

### Validation limits

- A real Anthropic API run produced 72 sample candidates across EN, PL and JA; all passed both pinned runtime profiles. Independent language-quality judging and complete Claude/Codex live validation remain incomplete.
- Controlled SDK/native tests verify isolation and cleanup, not every vendor configuration. The tested stock Nuxt CLI does not await close hooks on OS signals; await public `nuxt.close()` when managing it programmatically.
- Corrected live-validation pricing guards have fake-transport coverage but have not been rerun with paid traffic. No complete live competitor comparison or general translation-quality guarantee is claimed.

## Earlier unversioned notes

These entries are retained from the previous changelog. They describe earlier changes, not the 0.8.0 upgrade procedure; use the migration guide above for the current lock and ownership rules.

### Added

- Added the `ai` adapter with Google Gemini and Mistral providers.
- Added `translation.maxCost`, `--max-cost`, usage reports, and offline estimates with `--dry`.
- Added exit code 4 for runs stopped by quota or budget limits.
- Added `$note` and `$maxLength` source metadata.
- Added optional target-locale plural generation.
- Added the `anthropic` and `openai` API providers. The `ai` adapter now supports six providers: `google`, `mistral`, `anthropic`, `openai`, `claude-code`, and `codex`.
- Added the experimental `claude-code` and `codex` providers. They run your own logged-in Claude Code / Codex CLI through the vendor's agent SDK with all tools disabled. Install `@anthropic-ai/claude-agent-sdk` (`~0.3.322`) or `@openai/codex-sdk` (`~0.167.2`) to use them; both are optional peer dependencies.
- Added `ai.providers` for settings per provider, and `lexaflow.config.local.json` (or any `lexaflow.config.local.*`) for settings per developer.
- Added `--ai-provider` and `--ai-model` to `translate`, and the `LEXAFLOW_AI_PROVIDER` and `LEXAFLOW_AI_MODEL` environment variables.
- Added an interactive provider picker for `translate` in a terminal when no provider is set. It can save the choice to the local config and git-ignore that file.
- Added the `lexaflow provider` command to rerun the picker, with `--list` and `--json` to show detected providers.
- Added the error codes `AI_PROVIDER_UNRESOLVED`, `AI_PROVIDER_UNKNOWN`, `AI_KEY_MISSING`, `AI_SDK_MISSING`, `AI_CLI_MISSING`, `AI_NOT_LOGGED_IN`, `AI_AGENT_TOOL_USE`, and `AI_PICKER_NOT_TTY`. A cancelled picker exits with code 130.
- Added library exports `resolveAiProvider`, `selectAiProvider`, `detectAiProviders`, `loadAiProviderStatus`, `normalizeAiFileConfig`, `PROVIDER_INFO`, `effectiveTier`, `isAiProvider`, `getProviderDefinition`, `AI_PROVIDER_NAMES`, `AiProviderSettingsSchema`, `AiFileConfigSchema`, and the related types.
- Added `loadLexaflowConfig` options `aiProvider`, `aiModel`, `requireAiProvider`, and `onUnresolvedAiProvider`. Without `onUnresolvedAiProvider`, an unresolved provider throws `AI_PROVIDER_UNRESOLVED`; library users are never prompted.

### Changed

- Type change for readers of `QaConfig`: `unchangedAllowlist` and `leftover.ignore` are now `LocaleList`; use `localeListFor(list, locale)`. Configs that pass a plain list keep working.
- Node.js 22 now requires 22.22 or newer (chokidar 6). Node.js 24.11+ and 26 are unchanged.
- Updated all dependencies, including chokidar 6 and @pydantic/genai-prices 0.2.
- The packages are now `@bosdev/lexaflow`, `@bosdev/lexaflow-library` and `@bosdev/lexaflow-nuxt`, published to the npm registry. Update imports and the Nuxt `modules` entry. The CLI command is still `lexaflow`.
- Adapter results now join request items by `id`. Custom adapters should return `id`; a unique runtime `key` still works for one minor release and logs a deprecation warning.
- Lock files migrate from version 2 to version 3. Plural and variant keys are translated once after migration, then tracked per form.
- Only identifier-shaped strings such as `$API_KEY` are environment references. Other strings beginning with `$` stay literal. Start a literal identifier-shaped value with `$$`, for example `$$HOME` becomes `$HOME`.
- An unset environment reference now exits with code 2 instead of code 3.
- `createEngine` now resolves environment references and validates its merged config.
- `--verbose` and `--quiet` now set the library log level.
- DeepL now honors `batchSize` and `translation.retries`.
- `ai.provider` and `ai.apiKey` are now optional. The provider can come from a flag, an environment variable, the local config, or the picker. A missing `apiKey` falls back to the provider's environment variable. The flat `ai` shape still works.
- `createEngine` and the Nuxt module resolve `ai.providers`, `LEXAFLOW_AI_PROVIDER` and the key fallback like the CLI, without the picker. Without a provider, creating the AI adapter throws `AI_PROVIDER_UNRESOLVED`. Unset `$VAR` references in unused provider entries, and in the `deepl` section when another adapter is used, no longer fail.
- `LexaflowConfig.ai` is now typed `AiFileConfig`, with `provider` optional and a `providers` field, also after loading. Code that needs the resolved shape should parse it with `AiConfigSchema`.
- `ai.tier` no longer defaults to `free`. The default comes from the provider: `free` for Google and Mistral, `paid` for Anthropic and OpenAI. Subscription runs report `subscription`.
- `ProviderMeta.statusRequest` is now optional.
- `lexaflow init` now writes commented examples for all six providers and adds `lexaflow.config.local.*` to `.gitignore` in a git repo.
- `--max-cost` applies to subscription runs at list price when a price is known. Without a price, the run warns once and continues without the cap.
- `ai`, `@ai-sdk/google`, and `@ai-sdk/mistral` were updated, `@ai-sdk/anthropic`, `@ai-sdk/openai`, and `defu` were added as dependencies.

### Fixed

- `lexaflow init` now writes `{{name}}` in the example source. The old `{name}` was treated as literal text instead of a placeholder.
