# Migrate to grouped lock v8

Upgrade package, config, source/runtime rules, generated output, and lock state together. Version 0.8.0 uses grouped lock v8; version 0.7.0 uses entry-based state. There is no automatic v6/v7 converter, and deleting a lock is not a safe upgrade procedure.

## Snapshot before upgrading

Stop translation/watch processes and finish any interrupted transaction with the version that created it. Preserve unresolved recovery evidence rather than deleting journals or writer guards. Coordinate developer and CI upgrades so an older writer cannot use the new lock.

The commands below use an invented project with `lexaflow.config.ts`, `i18n.config.ts`, `locales/source/`, `locales/generated/`, and `.lexaflow-lock.json`. Adjust all paths to the actual config before running them. Include every source/output namespace and active shared/local config that you will change. Keep the snapshot private and outside version control; do not copy credentials or environment files into it.

```sh
set -eu
migration_snapshot="$PWD/.lexaflow-migration-snapshot"
mkdir -m 700 "$migration_snapshot"
cp package.json pnpm-lock.yaml lexaflow.config.ts i18n.config.ts "$migration_snapshot/"
cp -R locales/source "$migration_snapshot/source"
cp -R locales/generated "$migration_snapshot/generated"
cp .lexaflow-lock.json "$migration_snapshot/lock.json"
```

`mkdir` intentionally fails if the snapshot already exists. Record the old package version and the v8 build being installed. Keep any additional runtime plural rules and config files in the same matched snapshot. This does not run Git or change a remote.

## Validate and explicitly rebuild

After installing the intended v8 build, run offline validation before reading or rebuilding lock-dependent state:

```sh
pnpm exec lexaflow validate --config lexaflow.config.ts --json
```

Validate checks config, source DSL, render layouts, and present-output structural safety independently of the old lock format. Fix failures before continuing. `status`, QA, translation, and ordinary adoption refuse unsupported v1 through v7 locks; they never reset them implicitly. A malformed or unreadable output is an error, not an empty catalog.

Review the present English and French wording, then preview adoption:

```sh
pnpm exec lexaflow adopt --config lexaflow.config.ts --reset-lock --locales en,fr --dry --json
```

Rebuild only after accepting that wording for the current source:

```sh
pnpm exec lexaflow adopt --config lexaflow.config.ts --reset-lock --locales en,fr --json
```

Reset discards the previous lock state. Only the listed locales receive new baselines; include every target whose present output you intend to accept. Output files and missing leaves are not filled or rewritten. Valid existing values become protected baseline state for current input. Invalid present values remain unaccepted and cause a nonzero result; partial successful locale commits can remain. Ordinary adoption without reset preserves unrelated target states.

This is a freshness judgment, not a reconstruction of history. The rebuild cannot recover old machine/human ownership, source freshness, count history, or review acceptance. Baseline values are protected: after a later source change, `translate --mode missing` sees nothing to do and `translate --mode incremental` reports the value as pending and protected (exit 3) instead of retranslating it. For locales that a model wrote, rebuild them as machine-made so a normal run keeps refreshing them, and adopt hand-written or hand-checked locales as baseline:

```sh
pnpm exec lexaflow adopt --config lexaflow.config.ts --reset-lock --locales fr --origin machine --json
pnpm exec lexaflow adopt --config lexaflow.config.ts --locales en --json
```

The first command resets the lock, so run it before the plain adoption. `--origin machine` is refused for locales in `handWrittenLocales`. A project that already rebuilt with baselines can run `adopt --locales fr --origin machine` once without `--reset-lock`: recorded baselines with unchanged wording become machine-made and keep their recorded input. The conversion does not accept the current source; stale values stay stale, so source changes since the rebuild are retranslated by the next incremental run, and current values need no work. Human states and changed wording stay protected. Unchanged wording can be accepted for changed source input. Never put unconditional adoption in front of every CI translation, because that would make stale wording current without inspection.

Inspect the rebuilt state and both selection policies offline:

```sh
pnpm exec lexaflow status --config lexaflow.config.ts --json
pnpm exec lexaflow qa --config lexaflow.config.ts --json
pnpm exec lexaflow translate --config lexaflow.config.ts --mode missing --locales en,fr --check --json
pnpm exec lexaflow translate --config lexaflow.config.ts --mode incremental --locales en,fr --human-edits preserve --check --json
```

Check exits 3 for unresolved work in its selected mode and writes nothing. Missing mode selects and counts absence only; it does not repair empty, invalid, stale, drifted, untracked, or incomplete present values. Structural error diagnostics can still return a nonzero exit even with zero pending messages. Incremental preserve can report protected unresolved work without replacing it. QA is a separate quality gate; baseline/since filters and review memory cannot waive structural errors.

A later mutating missing-only run may synchronize provider-free source-locale runtime artifacts as `sourceFilesWritten`, even when every target already exists. Dry/check never do so. Snapshot source artifacts with target output and the lock.

## Selection and human ownership changes

The defaults are now incremental mode and human preservation. Present untracked values, drift, and human/baseline origins are protected. Force alone no longer means permission to overwrite those values. Use deliberate scoped replacement when inspection establishes that it is wanted:

```sh
pnpm exec lexaflow translate --mode incremental --locales fr --keys 'checkout.*' --force --human-edits preserve
pnpm exec lexaflow translate --mode incremental --locales fr --keys 'checkout.*' --force --human-edits replace
```

`--include-adopted` requires force and requests replacement in that scope; it conflicts with explicit preserve. Missing mode rejects force, prune, and reset-lock. Missing mode with `--human-edits replace` still preserves all present values. Unknown/orphan target leaves stay until explicit incremental prune.

Both requested CI recipes fill missing messages only:

```sh
# PR: DE to EN
pnpm exec lexaflow translate --provider ai --ai-provider anthropic --locales en --mode missing --human-edits preserve --non-interactive --max-cost 2 --json

# Dedicated run: DE to every configured target, including EN
pnpm exec lexaflow translate --provider ai --ai-provider anthropic --mode missing --human-edits preserve --non-interactive --max-cost 2 --json
```

Configure German source and the intended target list first. Inject credentials only into trusted jobs. The example budget is estimated admission control, not a guaranteed final invoice limit. Capture nonzero exits and keep coherent partial artifacts. These examples do not install, trigger, commit, or push a hosted workflow. Legacy `--ci` is separate: it deliberately returns a failure after successful translation, so use `--non-interactive` for translating CI jobs.

`handWrittenLocales` keeps its mutating incremental policy: fill absence, refresh valid stale still-matching values, and accept valid untracked/edited values without changing wording. It never accepts present values in missing mode or writes acceptance during dry/check. Invalid present values remain protected/unaccepted and unresolved; force, replacement, and count upgrades do not override this policy. Review always skips these locales. Removing the policy restores ordinary ownership protection, not automatic replacement.

## State and report changes

Lock v8 uses `version`, local `revision`, and `groups`. A GroupId is canonical JSON `[namespace, typedRuntimeKey]`, preserving string keys versus numeric array indices. Each target has whole-value `valueHash`, current-input `inputHash`, `origin`, optional `count`, and optional policy-bound `reviewed` memory. SHA-256 hashes replace legacy short hashes. There are no entry-wide source hashes, adopted arrays, or outdated arrays. Accepting or translating one locale never clears another locale's state.

Runtime action/status counters now count emitted groups. One Vue pipe message counts once. Provider translation rows retain EntryIds; standalone review requests and runtime result IDs use GroupIds. Existing report fields remain, with additive diagnostics and selection counters. `reviewFlagged` and `batchSizeChanges` retain provider-row units. Monetary observations may be unknown; retain null rather than inventing zero spend.

`AdapterUsage` and `AdapterEstimate` now accept `null` for `inputTokens` and `outputTokens`; optional `AdapterUsage.cacheReadTokens` also accepts `null`. Update custom adapters and numeric consumers to check each component before formatting or summing. An unknown contribution makes that aggregate component `null`, so `value ?? 0` would silently undercount. Explicit measured zero remains zero. CLI tables print `unknown`, while JSON retains numeric values and `null`.

Usage counts dispatched attempts, including failures and retries, while excluding setup checks and unsent requests. Available observations survive invalid output, truncation, SDK errors and cancellation. Optional `attempts` records retain known observations even when a total is unknown. Actual model identity is recorded only when observed; the configured pricing model is separate, and a mixed-model aggregate uses `model: 'multiple'`. Subscription `costUsd` remains zero independently from nullable `paidEquivalentUsd`. Keep these fields separate in your own reports. An independently reported list price can remain known when token measurements are missing. Otherwise pricing requires the measured components used by that model, including cache-write allocation and duration when its tariffs differ. Observations can retain `cacheWrite5mTokens` and `cacheWrite1hTokens`; an unresolved duration split stays unknown.

Custom adapters can throw `withAdapterUsage(error, usage)` to retain an operation's usage on an error. `getAdapterErrorUsage(error)` reads that snapshot. These helpers preserve the error class, so usage does not change fatal or setup-error handling. Glossary terminal errors also print available carried usage.

`maxCost` remains estimated API list-price admission, including request reservations and review. It does not guarantee a final vendor invoice ceiling. Token measurements and list-price equivalents can remain unknown after a request has been sent. With a threshold set, unknown prior paid-equivalent spend stops further paid-provider admission instead of resetting spend to zero. Subscription runs retain their advisory exception for unavailable model prices.

JSON-mode commands emit one object on stdout and logs on stderr. Fatal pre-result errors use `{ "error": { "code", "message", "file"?, "key"?, "locale"? } }`; partial work returns the normal result with errors/diagnostics and a nonzero exit. No second error object follows. `--json --watch` is refused. Existing exits remain 0 success, 1 QA gate, 2 invalid setup/input, 3 failed/unresolved work or deadline, 4 budget/quota stop, and 130 cancellation. CLI translation, watch and review handle SIGINT; library callers can pass `signal` and absolute `deadlineAt`, with a positive `shutdownTimeoutMs` defaulting to 10000. Stops retain completed work and partial counters without dispatching later requests.

`engine.watch(options)` now returns `Promise<WatchSession>` after filesystem readiness instead of waiting for shutdown. Keep `await session.closed` in long-lived consumers so background failures reach the caller. Replace synchronous `engine.stopWatch()` calls with `await engine.stopWatch()`, or use `await session.stop()`. Both stop methods cancel queued work and await active requests and watcher cleanup; repeated stops are safe. Normal stop resolves `closed`, while a fatal background failure or deadline rejects it. Watch does not run an initial translation. Source events trigger serialized, debounced cycles using the original session options and absolute deadline; repeated starts reuse the active session. The CLI waits for this lifetime, drains shutdown before returning 130 on SIGINT, and still rejects `--json --watch`. The current Nuxt hooks await readiness and stop and observe background failures.

If subscription cleanup exceeds its original shutdown allowance, grouped translation/review rejects with the exported `ExecutionCleanupError` and code `CLEANUP_TIMEOUT`. Its optional `result` retains the available partial translation or review report, including completed receipts and usage. `getAdapterErrorUsage(error)` also reads the aggregate usage. Unknown measurements stay null. CLI commands print the partial report once and exit with code 3. This error means the runner could not verify shutdown within the original time limit. Repeated cleanup uses the same deadline.

Provider output joins by explicit IDs. Duplicate or missing rows cannot replace output or create review acceptance. The built-in AI model protocol now requires `confirmedIds` alongside `corrections`: every requested review ID appears exactly once in one list. Update injected models and scripted responses; an empty corrections list alone no longer confirms anything. Custom adapters already return explicit `ReviewResult.confirmedIds` and must keep that contract.

Code using internal subscription `AgentRunner` hooks must return `finishReason` and may return `rawFinishReason`. Only an explicitly completed result is accepted; valid-looking JSON from a truncated, refused or interrupted response is withheld. Native budget/quota and cancellation errors retain their stop identity. Usual provider configuration needs no new flags.

Subscription children no longer inherit ambient proxy/CA overrides or Node startup code. Native process ownership currently requires Linux or macOS POSIX process groups; Windows fails before native startup. Claude checks first-party subscription account information before sending a prompt, disables user/project setting sources and retains only its structured-output helper. Codex uses an isolated startup directory and temporary homes with an auth-only link to the existing vendor auth file; keyring-only Codex logins are unsupported. Configure the vendor option `cli_auth_credentials_store = "file"` and sign in explicitly with `codex login` before rerunning Lexaflow. Lexaflow never extracts credentials or signs in automatically. The pinned SDK talks through an owned byte bridge. Teardown observes the native process and bridge exiting, with SIGKILL escalation inside one shutdown interval. Managed administrator hooks/settings, detached descendants and uninterruptible OS processes remain outside the supported boundary. Vendor auth/session/diagnostic storage outside the working directory may persist. This is not a zero-persistence mode or a universal OS sandbox.

## Runtime and guidance safety

Update browser plural rules and emitted artifacts together. `pluralRulesFor(locales, overrides, { mode, decimals })` must match output `pipePlurals` and `pluralDecimals`. Existing calls without the third argument keep CLDR/decimal-CLDR defaults. Source mode supports one/two/three-form zero/one/other layouts; named two/few/many or unsupported opaque layouts need explicit CLDR mapping. Profile changes affect v8 input freshness.

A literal Vue pipe must use `{'|'}`. Runtime syntax, token multiplicity, links, literals, HTML policy, and complete plural/gender groups pass a shared gate. Nuxt HTML defaults to rejection; explicit allowance must match its compiler. `$raw`, imported, and existing human values still require structural safety. New arrays/extensions wait for every required descendant instead of creating holes or null fillers; direct i18next array-index plural/gender variants need a named key inside the item.

Raw Vue/Nuxt source values no longer auto-escape malformed message syntax. They still convert configured source placeholders, such as `{{name}}` to `{name}`, and retain valid links, literals and plural forms. Write literal braces and at signs explicitly, for example `{'{'}text{'}'}` and `info{'@'}example.com`. A dangling brace or malformed link fails before provider dispatch or output/state changes. Ordinary non-raw source text keeps its automatic literal escaping; i18next raw values are unchanged.

AI verification uses the resolved runtime profile for the narrow singleton count-token exception. Ordinary repeated placeholders, links and literals keep exact parity. A permitted count-review collapse can use one `other` form even when overrides omit that category, while retaining count tokens; unrelated unknown or duplicate categories remain invalid.

Static link availability/cycle warnings are advisory without the application's actual loaded composition. `validation.linkFallbackLocales` is an analysis hint, not a full Nuxt/Vue fallback resolver.

Glossary, `ai.termNotes`, style, formality, and QA-policy changes invalidate relevant v8 review acceptance without scheduling translation. Term-note shorthand and `{ note, forms }` remain supported; only matching batches receive the notes. Review still selects QA findings only. Use explicit scoped force for an unflagged style refresh and explicit replacement for protected wording. Legacy v7 instructions required `--recheck`; v8 policy invalidation is automatic, while `review --recheck` remains an explicit bypass. Source DSL context/note/example edits still change input freshness.

## Private artifacts and Git merging

Add these exact ignore patterns in upgraded projects. Explicit `init` and `lock setup-git` also add them:

```gitignore
*.lexaflow-transaction.json
*.lexaflow-transaction.json.*.stage
*.lexaflow-????????-????-????-????-????????????.stage
*.lexaflow-????????-????-????-????-????????????.backup
*.lexaflow-write/
*.lexaflow-write.????????-????-????-????-????????????.stage
```

Keep the normal translation lock and source/output files tracked. Do not delete private recovery evidence merely because it is ignored. Local process-crash recovery is supported; unconditional power-loss, network-filesystem, and cross-application atomicity guarantees are not claimed.

Register the v8 Git driver once per clone:

```sh
pnpm exec lexaflow lock setup-git
```

The default invocation is `pnpm exec lexaflow lock merge-driver %O %A %B`. The driver merges whole target states, reports divergent same-target changes, and never unions incompatible fingerprints. Namespace lock merge accepts v8 only; it cannot import v6/v7 history. Retain matched snapshots until conflicts and output/state coherence are checked.

## Roll back the matched snapshot

Stop writers first. Preserve new recovery evidence and diagnose any incomplete transaction before restoring files. In the invented layout above, move current source/output aside rather than deleting them:

```sh
set -eu
migration_snapshot="$PWD/.lexaflow-migration-snapshot"
test ! -e "$migration_snapshot/source-after"
test ! -e "$migration_snapshot/generated-after"
mv locales/source "$migration_snapshot/source-after"
mv locales/generated "$migration_snapshot/generated-after"
cp -R "$migration_snapshot/source" locales/source
cp -R "$migration_snapshot/generated" locales/generated
cp "$migration_snapshot/package.json" package.json
cp "$migration_snapshot/pnpm-lock.yaml" pnpm-lock.yaml
cp "$migration_snapshot/lexaflow.config.ts" lexaflow.config.ts
cp "$migration_snapshot/i18n.config.ts" i18n.config.ts
cp "$migration_snapshot/lock.json" .lexaflow-lock.json
pnpm install --frozen-lockfile
```

Restore any other changed local/shared configs and runtime rules from that same snapshot. Reinstalling dependencies can require registry access; it is not a provider-generation step. Never restore only an old lock over new output, or run an old writer against v8 state. Coordinate rollback of developer and CI package versions together. No remote customer operation is part of this guide.

## Implementation and verification limits

The grouped engine/CLI, explicit rebuilding, shared message gate, recoverable local writes, and fake-provider workflows are implemented. Cancellation/deadline propagation, interruptible queues and retries, supported SDK abort controls and bounded runner waits pass fake-provider/SDK and real CLI signal tests. Failed-attempt observations and nullable usage are retained in partial results. DeepL cannot natively retract a sent HTTP request. Actual pinned SDKs with controlled fake executables now cover subscription startup controls and observed native/bridge teardown, including children that ignore SIGTERM; vendor managed-policy and detached-process limits remain. WatchSession readiness, serialized cycles and awaited shutdown are implemented. Installed-package tests cover Nuxt build/SSR, browser hydration, reactive count/locale changes, lazy resources, both missing-only CI recipes and owned process cleanup. Exact Node 22.22.0 and 24.11.0 minimums and Node 26 have been exercised with the separate 11.1.11 and 11.4.20 compiler/runtime profiles.

The Nuxt module now defaults `watchOnDev` and `translateOnBuild` to false. Normal development starts no watcher; production builds validate configuration, source and present-output structural safety without provider readiness or translation. Missing, stale and protected values alone do not fail that build. Use a separate scoped `translate --check` for completeness and freshness. Opt in explicitly with `watchOnDev: true` or `translateOnBuild: true`; build translation uses ordinary engine results and fails for unresolved selected work, provider failures or bounded stops. Successful translation permits the build. Both options are module-only. Relative source/output/lock paths resolve from the Nuxt root without changing process cwd. The module does not discover a config file: import the same configuration object in CLI config and Nuxt options. Development readiness awaits watcher startup only; Nuxt close drains the watcher and active work. Background failures produce one safe diagnostic per session. Package layout is unchanged, and subscription SDKs remain optional peer dependencies.

An actual Anthropic API run produced 72 sample candidates across EN, PL and JA, all passing both runtime profiles. Independent language-quality judging, successful real subscription generation and a complete live competitor comparison remain incomplete. Claude Code and Codex stay experimental. Corrected live-validation pricing guards have fake-transport verification only; no further paid run has verified those corrections. Runtime checks and controlled SDK/native tests do not certify linguistic quality, vendor quota or every managed vendor configuration.

The tested Nuxt CLI 3.37.0/Listhen 1.10.1 exits on SIGINT/SIGTERM without awaiting Nuxt close hooks. Watch lifecycle checks explicitly await public `nuxt.close()` before OS termination; physical runner cleanup is tested separately. Await that public close operation when managing Nuxt programmatically.
