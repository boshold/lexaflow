# Changelog

## 0.12.3

- Publish to npm through trusted publishing (OIDC) instead of a long-lived token.

## 0.12.2

- Point npm metadata and documentation links at the new GitHub repository under the Boshold organization.

## 0.12.1

- Expanded the npm READMEs with setup examples for the CLI, library, and Nuxt module.
- Patched the transitive `minimatch` version in the development and Nuxt consumer lockfiles.

## 0.12.0

### Added

- `validate` reports unknown config keys and suggests corrections. Run `validate --strict` to reject them in CI.
- Set `ai.reviewMeaning: true` to try additional meaning checks during review. An unresolved conflict leaves the group pending and the CLI reports its key and locale. The default keeps the 0.10.1 review behavior.

### Changed

- First npm release under `@bosdev`.
- Require Node 24.15.0 or a newer Node 24 patch, or Node 26.
- After an interrupted provider request, `recover --dry-run` reports possible charges. Check provider usage before allowing another request with `recover --acknowledge-provider-cost`.
- CLI help and version lookup load without starting the translation runtime.

## 0.10.1

### Fixed

- `translate --prune` keeps old translations and lock entries when a replacement message fails. It can also replace a deeply nested namespace with one translated value.
- Recovery checks staged bytes immediately before replacement and recognizes its own write lease regardless of JSON field order.
- Vue linked messages can be reordered when a source link ends in punctuation. i18next translations must preserve the original nesting syntax.
- QA catches newly introduced invalid escapes even when another escape is valid. Plural checks account for explicit zero branches.
- Config validation catches fractional count settings, malformed custom adapters, duplicate plural categories and unknown path placeholders. Repeated target locales run once.
- AI review receives gender variants. Cost estimates include plural review corrections and retry instructions for catalogs containing only plurals.
- The AI adapter preserves distinct placeholders when a provider reuses a new token ID. Invalid usage measurements no longer erase saved estimates.
- The CLI identifies Claude and OpenAI models correctly in usage reports when provider metadata is missing.
- The Nuxt module skips watcher startup if the development server closes while provider setup is pending.

## 0.10.0

### Breaking

- `@bosdev/lexaflow-library` exports 226 names instead of 289. Names that existed twice keep one spelling (`LexaflowEngine`, `TranslateOptions`, `TranslateResult`, `QaResult`, `ReviewRunResult`, `TranslationLock`, `parseLock`, ...; duplicate `Group*` aliases were removed), and undocumented engine internals (`runPipeline`, `admitCandidate`, `tokenize`, `createWatcher`, ...) are no longer exported. The CLI, the config and the Nuxt module are unchanged. [`docs/migration-0.10.md`](docs/migration-0.10.md) lists every removed name and its replacement.

### Added

- Types that exported functions and the adapter interface already used can be imported by name, among them `MergeOptions`, `MessageDiagnostic`, `TransactionJournal`, `ResolvedPluralProfile`, `PipePluralMode` and the emitter option types.

### Changed

- The optional subscription SDK peers moved to the current releases: `@anthropic-ai/claude-agent-sdk` `~0.3.330` and `@openai/codex-sdk` `~0.171.0`. Projects that use `claude-code` or `codex` update the SDK with lexaflow.
- `@bosdev/lexaflow-nuxt` depends on `@nuxt/schema`, which its type declarations import.
- `@intlify/message-compiler` 11.4.23, `ai` 7.0.179, `@ai-sdk/google` 4.0.124. The repository uses pnpm 12.23.0.

### Fixed

- TypeScript projects with `skipLibCheck: false` could not compile against `@bosdev/lexaflow-library` 0.9.0 and 0.9.1 ("Could not find a declaration file for module 'json-schema'"). The package depends on `@types/json-schema` again.
- `claude-code` reported "not logged in" with Claude Code 2.1.330, which leaves out the API key source when no key is in use. A missing source now counts as no API key; a named one is still refused.
- `codex`: three features that Codex 0.171 turns on by default (`code_mode_host_grpc`, `code_mode_host_output_truncation`, `tui_workspace`) are switched off for lexaflow runs like the other tool features.

## 0.9.1

### Added

- `qa.severity` takes a level per target locale: `severity: { 'plural-forms': { '*': 'warning', fr: 'info' } }`. `'*'` is for the other locales; without it they keep the default. It applies in `qa`, in the checks of a fresh translation, in the `review` selection and in the flagged review. The review policy hash uses the level of its own locale, so a plain severity hashes as before and a per-locale change invalidates review acceptance only for that locale. (#75)

### Fixed

- Term notes: the model sometimes added a qualifier from a note to the translation (`Kelter reinigen` became "Clean the cider press" with the note "Fruit press for apple cider"). The note rule now also says never to add a word from a note that the source does not contain. Only requests with a matching note change; a recorded Message Batch or prompt-cache prefix of such a request misses once. No translation becomes pending. The README recommends a note shape. (#79)
- `alphabet` did not see a letter of a sibling language inside the shared base alphabet. It now reports Russian letters that the target language does not write (`ы`, `э`, `ъ`, `ё` in `uk`; `ы`, `э`, `ё` in `bg`; `и`, `щ`, `ъ` in `be`; the Russian-only letters in `sr` and `mk`) and `ß` in `de-CH` and `de-LI`. A word of the source and `qa.alphabet.allow` entries stay exempt. `qa` can report new `alphabet` warnings for stored values. (#73)
- A cancelled or timed-out `translate --reset-lock` on an unreadable lock (for example an older lock version) lost the translations it had already paid for: they were reported as `WRITE_FAILED` and nothing was written. The unreadable lock is now replaced in that case too, and the finished values are kept.
- `lexaflow recover` (and `recoverGroupedTransaction`) refused a project whose outputs are not below the lock file's directory (`lockFile: 'state/lock.json'`, or an `outputDir` outside the project) with "Journal names files outside the project directory". Files below the working directory and the configured `outputDir` are accepted now; anything else is still refused.
- Estimate calibration: one run with far more output than planned could push the low end of the range below zero, after which every `--dry` and `--max-cost` run for that model failed with "Offline translation estimate failed" until `.lexaflow-calibration.json` was deleted. The measured spread is capped, so the range stays between half and twice the estimate.
- Nuxt `translateOnBuild`: a batch stop is reported as `BATCH_STOPPED` and a fatal stop as `FATAL_STOPPED` with exit 1; both were reported as `QUOTA_STOPPED` with exit 4.
- The library errors for failed lock merges, imports and invalid sources carry `exitCode: 1`; they carried 3, which is reserved for `translate --check`. The CLI already exited 1.
- `review` accepts `--provider`, `--ai-provider` and `--ai-model` like `translate`; the options were validated but not registered.
- `lexaflow init` refuses to write a second config when one with another extension exists (`lexaflow.config.mts`, `.js`, `.json`, ...), and git-ignores `.lexaflow-batch.json`; `lock setup-git` does too.
- `glossary suggest` exits 1 after a fatal stop, like `translate` and `review`; it exited 4.
- `translate` text output no longer prints an empty `Hand-written:` line for projects without hand-written locales.
- Help text: `review --checks` lists every default check (it left out `quotes` and `invisible`), `--max-cost` says it is an estimate threshold, `import --config` says it is ignored.
- `AdapterConfig`, `ConfigLoadError`, `GroupWatchOptions`, `QaSeverityLevel` and `ExecutionControl` are exported from the library; exported functions used them, so they could not be named.
- `qa` text output: the totals count message validation diagnostics as well as findings, which made them look wrong ("88 warnings" above 16 listed findings). A line now says how many diagnostics the totals include. JSON output is unchanged.
- A source file or output file whose root is not an object (`null`, an array, a plain value) now fails with "root must be an object" when it is parsed, instead of being passed on and failing later. A YAML file that is empty or holds only `null` still reads as empty.
- `glossary` reported correct values in three regular cases. Cyrillic `е` and `ё` now match each other (`мёд`, `мед`). A Romanian term may take its enclitic article (`vapor`, `vaporului`). A Czech, Slovak, Polish, Russian or Ukrainian infinitive matches its participles, with the usual change of the last stem consonant (`доставить`, `доставлена`; `vrátit`, `vrácen`). Term notes match source terms the same way. (#76)

### Changed

- The README is a short user guide with a quick start and a copy-paste prompt for setting lexaflow up with a coding agent. The reference moved to [`docs/`](docs/README.md). The agent prompt ships with the CLI as `AGENTS.md`.
- Key and file globs are matched with `picomatch` directly; `micromatch` is no longer a dependency. Matching is unchanged.
- Patch updates of the AI SDK packages and `@pydantic/genai-prices`.

## 0.9.0

See [Migrating to 0.9](docs/migration-0.9.md) for what to change.

### Breaking

- Exit codes: 0 success; 1 the work failed (pending or failed values, provider error, deadline, write conflict or recovery, QA findings, a failed write (`WRITE_FAILED`), a fatal stop of translate or review, adopt with invalid values, import or `lock merge` with an error diagnostic, internal errors; `lock merge` with entry conflicts alone exits 0, the Git merge driver exits 1 on conflicts); 2 usage or configuration error; 3 only for `--check` with unresolved work, or `--ci` when anything was translated; 4 a quota, budget or batch stop; 129, 130 and 143 for SIGHUP, SIGINT and SIGTERM. Scripts that treated 3 as "work failed" must check for 1.
- Config: `extends`, `$env`/`$development`/`$production` sections and `.lexaflowrc*` files now fail with `CONFIG_LOAD_FAILED` instead of being ignored, and `package.json` config is no longer read. Import shared settings and spread them in `lexaflow.config.ts`.
- Config types are derived from the zod schemas: `LexaflowConfig` is the resolved shape with every default required (`handWrittenLocales`, `translation.mode`, `translation.humanEdits`, `validation.linkFallbackLocales`, `validation.htmlMessages`), `ai` is the resolved provider config and the `DEFAULT_*` constants are readonly. Use `LexaflowConfigInput` for what users write. New `AdapterConfig`.
- `LoadConfigOptions.overrides` is a `LexaflowConfigInput` and is deep-merged; a new `defaults` option sits below the config files.
- CLI exports: `program`, `resolveConfigOption`, the per-command handler modules and `EXIT_CANCELLED` are removed.
- Hand-written locales (`handWrittenLocales`): adopted (`baseline`) and accepted (`human`) values are no longer translated again when the source changes. They are kept, counted as `outdatedProtected` and reported with a `HAND_WRITTEN_OUTDATED` warning; they do not make `translate` or `--check` fail. Only machine values are refreshed. (#98)
- `--reset-lock` on a readable lock resets only the selected locales.
- Estimate: output, review thinking and schema tokens are now counted, so `--dry` numbers rise (about 57% in a smoke run). `--max-cost` gates each request on the high end of the estimate range (1.3 times the estimate while uncalibrated).
- Review errors: a wrong `reviewModel` or a rejected key during review fails the run instead of warning "review skipped". With `review: 'flagged'`, the translations are written and locked and the run stops with reason `fatal` (exit 1) naming the model.
- Retries: errors without a network code (any `TypeError`, other `code` values) are no longer retried. Backoff has 0 to 25% jitter.
- Subscription providers (`claude-code`, `codex`) default to a 15 minute request timeout and retry a timeout at most once; they are not supported on Windows and fail at start.
- DeepL target mapping: `zh-TW`/`zh-HK`/`zh-MO` to `zh-HANT`, `en-AU`/`en-CA`/`en-NZ`/`en-IE`/`en-IN` to `en-GB`, `pt-AO` and other `pt-*` to `pt-PT`, `es-MX` and other Latin American `es-*` to `es-419`, `fr-CA`, `de-CH`/`de-LI` to `de-CH`, `no` to `nb`. An unsupported locale or an invalid `formalityPerLocale` is a config error before any request.
- Library watch: `watch()` installs no SIGINT/SIGTERM handlers unless `handleSignals: true`. The CLI handles signals itself.
- Nuxt: the module loads `lexaflow.config.*` (and `.local`) from the Nuxt root or the `configFile` option, defaults `outputFormat` to `nuxt-i18n`, needs Nuxt 4 (`nuxt ^4.0.0` peer dependency) and checks provider and key at startup with `watchOnDev`.
- Plural and plain messages are sent in separate batches, so plain answers carry no plural forms (about a third less output on mixed catalogs; `--dry` estimates drop accordingly). Recorded Message Batches and prompt-cache prefixes of mixed batches miss once and are re-sent; the lock is unaffected.
- `qa` reports new warnings on stored values (`uxxxx`, `control`, `entity`), which can fail a `qa` step in CI.

### Added

- `lexaflow recover` (`--dry-run`, `--json`) finishes or rolls back an interrupted write. The library exports `inspectGroupedRecovery` and `recoverGroupedTransaction`.
- `translate --check`, `--dry` and `status` list pending keys per locale with their reason (`blocked`, `missing`, `invalid`, `stale`, `untracked`, `drift`, `count`). The text shows ten per locale; JSON has `pendingGroups` (at most 50 per locale) and `pendingGroupsOmitted`. (#90)
- Estimate range: `--dry` and the pre-run estimate print low, mid and high per locale and in total, and whether earlier runs calibrated them (`estimate.range`). Calibration data goes to `.lexaflow-calibration.json` next to the lock; `ai.calibration: false` turns it off. `init` and `lock setup-git` git-ignore the file.
- The usage summary lists each model when translation and review use different models. (#78)
- `status` and the translate summary show kept outdated hand-written values; the Nuxt build logs a warning for them when `translateOnBuild` is `true`.
- `ai.requestTimeoutMs` (1 s to 1 h; default 120 s for translation, 300 s for review). A stalled request is aborted and retried. (#103)
- Admission: every AI answer passes the shared checks and the write gate before it is accepted. A refused answer is retried with the real reason, so an answer the write gate would refuse is no longer paid for and then discarded. Findings the gate does not enforce get at most max(5, 3% of items) extra retries per locale; past that they are left to `qa`. A write-gate refusal now names its reason.
- `ADMISSION_SOFT_BUDGET_EXHAUSTED` info diagnostic with the number of answers accepted with soft findings.
- New qa checks: `uxxxx`, `control`, `entity` (warning) and `artefact`, `duplicate`, `truncation` (info).
- `SOURCE_LINK_KEY_FUSED` warning when a source link swallows the text after it (`@:privacy.`).
- `LOCK_REPLACED` when an unreadable lock is replaced by `--reset-lock`.
- `ConfigLoadError` (`CONFIG_LOAD_FAILED`) with file, line and column. Errors show code, file and position in text and `--json`; `--verbose` adds the cause chain.
- `glossary suggest` and `lock setup-git` accept `--json`; `--json --help` prints one JSON document. Data goes to stdout, logs to stderr.
- Library exports: `PendingGroup`, `PendingReason`, `PendingReasonSchema`, `EstimateRange`, `admitCandidate`, `restoreMemberAnswer` and the check registry types.

### Fixed

- `qa` reported a `placeholders` error for a target that writes a linked message as `@:{'key'}` where the source has `@:key` (models do this in languages without spaces, and the write gate accepts it). Both spellings now count as the same link.
- One unwritable value or locale no longer aborts `translate` and discards paid translations; it is reported as `WRITE_FAILED` and only the affected values are held back.
- A leaf turned into a namespace, or back, is reported as `OUTPUT_PATH_BLOCKED` with the remedy; `--prune` removes the blocking entry. Blocked groups are not sent to the provider.
- A missing or unauthorized review model no longer discards paid translations, with `review: 'flagged'` and with `review: true`. Finished batches are written, the rest stays pending and the run stops with reason `fatal`. Tool use by an agent during review still discards the locale.
- SIGINT, SIGTERM and SIGHUP stop translate, review and recover gracefully and keep finished work; a second signal exits at once. Read-only commands exit at once; adopt, merge, import, qa and glossary suggest finish their write first.
- All CLI output passes a secret redactor; long ids that are not secrets (such as in paths) are no longer redacted.
- The engine throws `ConfigError` instead of a raw `ZodError`.
- Baseline and glossary files are written atomically.
- The lock merge driver names each conflicting entry (`LOCK_MERGE_CONFLICT: [locale] <group>`).
- `adopt` reports `cleared` values.
- Watch survives write contention and a lock in the middle of a git merge.
- Stale write guards: a guard with a reused PID or from an earlier boot is reclaimed only when the machine id matches; guards of other hosts or containers are never reclaimed. Recovery cannot deadlock on guards outside the config, refuses journal resources outside the project and recovers after a locale, namespace or `output.path` change.
- vue-i18n links next to letters (Japanese, Chinese) no longer fail the write gate; they are written as `@:{'key'}`, and the gate treats `@:a` and `@:{'a'}` as equal.
- `--max-cost` no longer aborts the retry after a 5xx, 429 or network failure; retries respect `translation.concurrency`.
- DeepL: an exhausted quota stops the run as a quota stop, a rejected key fails at once, 5xx answers are retried.
- Message Batch polling survives short API outages: Message Batch API calls other than the submission are retried up to 5 times after a 429, 5xx or network error; other errors stop at once.
- Gemini flash models get flash rate limits (free 10 rpm, paid 1000; flash-lite 15 and 4000).
- The Anthropic status check uses `ANTHROPIC_BASE_URL`; codex remembers models that reject minimal effort.
- The prompt cache is reused across locales.
- Offline `--dry` uses the vue pipe rule (#71); the tokenizer fallback warns.

### Performance

- `status`, `qa`, `validate` and a translate with nothing to do are about 3 times faster on large catalogs (5,000 keys in 3 locales: `status` 6.8 s to 1.5 s).

## 0.8.8

### Fixed

- A model answer whose non-ASCII characters came back mis-decoded (UTF-8 read as a single-byte code page, such as `Ă©` for `é`, or `Ă` and a plain space for `à`) was retried at full price, in a `--batch` run synchronously. Such an answer is now repaired first. Each mis-decoded sequence of Windows-1252 (also Latin-1), Windows-1250 or ISO-8859-2 is turned back into its character, and the correct characters of a mixed answer stay. A sequence is repaired only when all three code pages that can write it read the same character; Windows-1250 and ISO-8859-2 give the same bytes different letters (`ĂŠ` is `Ê` or `é`), so such sequences are never guessed. Other Latin code pages (ISO-8859-3/4/10/13/14/15/16, Windows-1254/1257/1258, Mac Roman, Mac Central European) are never repaired through but veto: a sequence one of them reads as another letter of the target language is left alone. A repaired character must be a letter of the target language's alphabet or a typographic mark and fit its word's case; for a language whose alphabet is not known nothing is repaired. The repair is all or nothing per value: if anything that could still be a mis-decoded sequence is left in the answer or the result, the value is retried. The code page tables are embedded (generated from the WHATWG Encoding Standard index files and the Unicode.org Apple mappings by `packages/lexaflow-library/scripts/generate-code-pages.mjs`), so the repair works the same on every supported Node version and does not depend on the ICU of the build. The repaired answer is kept only if it passes every check (encoding, placeholders, forms, echo, literals, script); otherwise it is retried as before. The repair runs only on answers the encoding check rejects. It never repairs a sequence whose characters are all letters of the target language's own alphabet (Slovak `PÄŤ` stays and is retried), never puts a lower-case letter between upper-case ones, and in `ro` and `vi` never touches an `Ă` before a space, no-break space, soft hyphen, dash or letter. Such answers are retried as before. The summary prints `Repaired encoding <locale>: N`; repaired review corrections are not counted.
- A value with a stray double quote the source does not have passed every check. A new qa check `quotes` (default `warning`) reports a value with an odd number of double quote marks (`"` `“` `”` `„` `«` `»` counted together) where the source has an even number, and names a trailing quote. A quote between two letters (Hebrew `צה"ל`) is not counted. New model output with unpaired quotes is retried. `lexaflow review` sends `quotes` findings too. Known: a bare inch or quote mark in a value whose source has none is reported (and retried in new model output) by design; set `qa.severity.quotes: 'off'` to turn the check off.
- Zero-width characters in a value whose source has none passed every check. A new qa check `invisible` (default `warning`) reports U+200B, U+FEFF and U+2060 in any locale, and U+200C and U+200D only in Latin, Cyrillic and Greek locales (Arabic-script and Indic languages need them). New model output loses U+200B, U+FEFF and U+2060 without a retry, since no language needs them in a message and removing them changes nothing visible. A joiner in a Latin, Cyrillic or Greek locale is retried instead of removed, so a model answer is never altered where the character might matter. `review` sends `invisible` findings too.
- A count message with a second variable (`{count} of {total} books`) could get the noun of the other number declined by the count in each form. Such items now carry `fixedVariables` with the other variable names, and the request carries a `variableRule`. The rule says that words belonging to those variables keep one wording in every form, correct for any value (plural or a neutral construction such as "total: {total}"), and that only the words of the count change. The instructions are unchanged.
- Hashes: no source, group input, lock or review policy hash changes, and no check revision. The `quotes` and `invisible` checks join the review policy hash only at a severity other than their default, so review memory recorded before stays valid. `qa` can report new `quotes` and `invisible` warnings for stored values; it changes no stored value and makes none pending. Only requests with a count message that has another variable change their body. A batch recorded by 0.8.7 still matches all other requests; those requests go synchronously. Replayed answers pass the new repair and quote check like any answer.
- Going back to 0.8.7: once `lexaflow review` has accepted a `quotes` or `invisible` finding, the lock's review memory names the check, and 0.8.7 cannot read that lock. Revert such acceptances (or the lock) before downgrading.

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

- `$countMessage` source hint (`true` or `false`): decides whether a one-form value is a count message, for example `false` for an index such as `Shelf {n}`. `$countMessage: false` on a value with plural forms is a source error. See [Count messages](docs/source-hints-and-plurals.md#count-messages).
- `ai.reviewFlaggedShare` (0 to 1, default `0.02`): the share of flagged items the `--dry` estimate assumes for `review: 'flagged'`.
- Message Batches for Anthropic: `ai.batch: true` or `translate --batch` sends the first request of every batch of all locales as one Message Batch at half price, without a cache marker. Results take minutes to hours (at most 24). Errored and expired requests and all follow-ups (echo, verify and plural retries, review) go the usual synchronous way. The batch is recorded in `.lexaflow-batch.json` next to the lock before it is submitted, so a crash, Ctrl-C or `--batch-timeout` never submits it twice: the next `--batch` run resumes it. `--batch-cancel`, `--batch-discard`, `--batch-discard-pending` and `--batch-adopt <id>` handle a recorded batch (a batch whose id was lost is cancelled only with `--batch-adopt`); expired results (after 29 days) stop the run instead of submitting again; a run without `--batch` stops while one is recorded. `--max-cost` checks the batch estimate before submitting and the real batch cost plus the expected follow-ups after the results. `--dry --batch` shows the batch share and the follow-ups. See [Message Batches](docs/ai-providers.md#message-batches-anthropic).

### Changed

- Display-only count labels stay one form: a one-form value whose count placeholders all stand in the parentheses at its end (`Loans ({count})`, also followed by `:` or `.`) or after its last colon (`Loans: {count}`), with no words in that part, is no count message any more. As a count message such a label got plural forms, and in languages whose `one` form may omit the count it rendered without the number for 1. An existing target with plural forms is no count hint for such a label.
- Items that fail verification are retried after the locale's batches, collected into requests of up to 10 items, each with its earlier answer and the problem found. An item that fails again continues with requests of its own until `translation.retries` is used up, so the number of attempts per item is unchanged. Echoes keep their path (smaller batches, then a single-item request with the echo hint), and `translation.failureMode: 'abort'` still retries at once.
- With `output.pipePlurals: 'cldr'` the rule on omitting count placeholders is always part of the translate and review instructions, not only for batches with such an item, so every request of a locale shares one cached prefix.
- Anthropic prompt caching: a prefix that only one planned request of a locale run uses (often the single flagged-review request) is sent without a cache marker, since its write would cost more than plain input and nothing would read it.
- The Anthropic estimate is calibrated against Claude's tokenizer, measured with Anthropic's token counting endpoint: prompt tokens 1.58 times and answer tokens 1.6 times the `o200k_base` count (was 1.08 for both), plus 300 tokens per request for the output schema (was 1,300). The cached prefix is the scaled instructions plus those 300 tokens. See [How the Anthropic estimate is calibrated](docs/ai-providers.md#how-the-anthropic-estimate-is-calibrated).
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

- Prompt caching for Anthropic: `ai.promptCache` (default `true`) marks the repeated prefix of translate and review requests (instructions and output schema) for caching. The first request of a prefix in a locale run is sent alone and the others follow once it has answered (at most 2 minutes later), so they read the cache instead of all writing it. The rate limiter leaves cache reads out, as Anthropic does for its input token limit. Prefixes below the model's minimum cacheable length are not marked. Other providers are unchanged. See [Cost and prompt caching](docs/ai-providers.md#cost-and-prompt-caching).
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

- Glossary: a longer key wins. A glossary key no longer applies where a longer key's match covers it: with `key` and `car key` as keys, "Lost car key" no longer demands the translation of `key`. A shorter key that also occurs on its own in the text still applies, and two matches that overlap without one containing the other both apply. This holds for the `glossary` check of `qa` (`checkValue`), for the entries sent with translate and review requests, and for the flags of `review: 'flagged'`. See [Overlapping glossary keys](docs/glossary-and-notes.md#overlapping-glossary-keys).
- Term notes: a longer glossary key that matches covers term-note matches inside it, so the note of `light` is no longer sent for "Traffic light" when `traffic light` is a glossary key.

### Upgrading from 0.8.2

- The lock format is unchanged (v8); no rebuild is needed.
- `qa` can report fewer `glossary` warnings: a shorter key inside a longer key no longer counts there. No new warnings appear.
- Requests send fewer glossary entries and term notes when keys overlap, so a new translation of such a value may differ. Give a longer glossary key a term note of its own where the shorter term's note mattered.
- The review check revision moves to 6. Review acceptance recorded before is invalidated once: warnings that `review` had accepted show up in `qa` again until they are reviewed again. No translation work is created, and no value changes.

## 0.8.2

### Added

- `encoding` also re-encodes with Mac Roman and Mac Central European, so UTF-8 read as a Mac code page is found (`Caf√©` for `Café`, `ńĪ` for `ı`). Like other certain findings, a fresh translation with such characters is rejected and retried.
- New `alphabet` qa check (warning): a letter outside the target language's alphabet inside a word, such as a look-alike from another Unicode block (`StraƟe`) or a garble no single code page explains (`maÃŪtre`). ASCII and Latin-1 letters are accepted for names and loanwords, and words of the source are not reported. Add other names to `qa.alphabet.allow`. Locales whose alphabet is not known are not checked. It is never rejected when written, but it flags the value for `review: 'flagged'`, and `review` can accept it. See the [check table](docs/qa-checks.md#checking-the-output).

### Upgrading from 0.8.1

- The lock format is unchanged (v8); no rebuild is needed.
- The review policy now includes `qa.alphabet.allow`, and its check revision moves to 5. Review acceptance recorded before is invalidated once: warnings that `review` had accepted show up in `qa` again until they are reviewed again. No translation work is created, and no value changes.
- `qa` can report new `encoding` and `alphabet` warnings on existing values. Set `qa.severity.alphabet: 'off'` to turn the new check off.

## 0.8.1

### Added

- `adopt --origin machine` accepts present values of the listed locales as machine-made. A later source change makes them stale, and a normal `translate --mode incremental` run retranslates them without `--force`; `--mode missing`, hand edits and hand-written locales keep their protection. Without `--reset-lock` it converts recorded baselines once and keeps their recorded input, so values whose source changed since adoption are retranslated. It is refused for `handWrittenLocales`. See [Adopting machine-made locales](docs/adopting.md#adopting-machine-made-locales) and the [migration guide](docs/migration.md).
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
- Existing values with plain edge spaces are not repaired automatically. They keep rendering trimmed, are not stale, and get the warning. Refresh such keys deliberately, as described in [Edge whitespace in plural forms](docs/source-hints-and-plurals.md#edge-whitespace-in-plural-forms).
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
- The packages are now `@bosdev/lexaflow`, `@bosdev/lexaflow-library` and `@bosdev/lexaflow-nuxt`. Update imports and the Nuxt `modules` entry. The CLI command is still `lexaflow`.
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
