# CLI reference

This page covers the `lexaflow` commands, how they find the config file, translation modes for CI, exit codes and JSON output.

## CLI basics

`translate` is the default command: `lexaflow` without a command runs it. `init` creates `lexaflow.config.ts` and an example source file; it stops with exit code 2 when any `lexaflow.config.*` file already exists, whatever its extension.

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

`lexaflow validate --strict --json` exits with code 2 when a config file has an unknown key. Ordinary validation lists these keys under `warnings`. Strict validation lists them under `errors`. Other validation warnings keep their severity.

`translate` also accepts `--mode incremental|missing`, `--human-edits preserve|replace`, `--json`, `--force`, `--include-adopted`, `--reset-lock`, `--prune`, `--provider <name>` (adapter), `--ai-provider <name>`, `--ai-model <id>`, `--max-cost <usd>`, `--check`, `--non-interactive`, `--ci`, `--verbose`, `--quiet`, and `--config <path>`. Anthropic runs also take `--batch`, `--no-batch`, `--batch-timeout <minutes>`, `--batch-cancel`, `--batch-discard`, `--batch-discard-pending`, and `--batch-adopt <id>` (see [Message Batches](ai-providers.md#message-batches-anthropic)).

Config-backed commands find their config file in this order: its own `--config <path>`, a global `--config <path>` before the command name (`lexaflow --config i18n/lexaflow.config.ts qa`), the `LEXAFLOW_CONFIG` environment variable, then the default lookup (`lexaflow.config.*` in the working directory). An explicit path (flag or variable) that does not exist stops with a configuration error and exit code 2. In a monorepo, set `LEXAFLOW_CONFIG` once in the script instead of repeating the flag:

```json
{ "scripts": { "i18n": "LEXAFLOW_CONFIG=i18n/lexaflow.config.ts lexaflow" } }
```

`defineConfig` accepts the config as written in the file: nested fields with a default (such as `output.namespaceMode` or `interpolation.suffix`) may be left out. `provider` chooses or lists AI providers. `lock merge` copies supported v8 group states into the current lock under selected namespaces (see [Namespaces and file layout](namespaces.md#namespaces-and-file-layout)). `import` converts an existing runtime file into JSON, JSON5, or YAML source without loading project config or creating a translation lock:

```sh
pnpm exec lexaflow import --format vue-i18n --input existing/en.json --output locales/source/common.json5 --locale en
```

Import preserves runtime strings and dense arrays, not lost DSL context or translator intent. Conversion that would lose runtime content is refused.

Use `--provider` to select the adapter and `--ai-provider` to select the AI service. For example, this estimates a Polish translation with Anthropic using the project's existing configuration:

```sh
pnpm exec lexaflow translate --provider ai --ai-provider anthropic --locales pl --dry
```

For CI:

- `--check` translates and writes nothing. It exits with code 3 when work is unresolved in the selected mode, and 0 otherwise. It lists the pending keys per locale by reason (`missing`, `stale`, `invalid`, ...), ten per locale in text; `--json` has the list in `pendingGroups` (at most 50 per locale) and the rest counted in `pendingGroupsOmitted`. `status` lists them the same way. It needs no provider, estimate, or API key. Missing mode checks absence only; incremental mode also reports stale, invalid, untracked, drifted, or count-incomplete work, including protected values.
- `--non-interactive` never shows a prompt, also in a terminal. Without a terminal there is no prompt anyway. Use it in a job that translates; saving or committing the result is the consumer workflow's choice.
- `--ci` is kept for existing setups: no prompts, and after translating the command exits with 3 when anything was translated and with 1 when something failed.

`translate` constructs a provider only for eligible live work. Protected pending values need no key. A no-work run can still synchronize provider-free source-locale artifacts; unchanged output and lock bytes stay unchanged. Run `pnpm exec lexaflow --help` or `pnpm exec lexaflow <command> --help` for the full syntax.

## Find the right command

| Task | Command and options |
| --- | --- |
| List existing QA findings | `qa --all` lists every finding. Use `--limit <n>` to cap each check or `--include-reviewed` to show findings a reviewer accepted. |
| Check changes in CI | `qa --since <git-ref>` checks changed values. To track existing findings, run `qa --write-baseline <file>` once and pass `--baseline <file>` on later runs. |
| Estimate a targeted review | `review --dry --checks <checks> --min-severity warning` estimates the cost for the selected checks. Add `--recheck` to include previously accepted values. |
| Draft a glossary | `glossary suggest --locales de --out glossary.de.json --max-terms 20 --dry` estimates the run. Remove `--dry` to write the file. Use `--from-glossary <locale>` and `--reference-mode hint\|pivot\|none` to reuse terms. `--wrap` includes the locale key for a single target. |
| Configure Git merges | `lock setup-git` registers the merge driver. Pass `--command <cmd>` when the repository uses a custom CLI launcher. |
| Check the installed version | `lexaflow --version` prints the version of the running CLI. |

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

Missing mode rejects `--force`, `--prune`, and `--reset-lock` before side effects. `--include-adopted` requires `--force`. When a source key becomes a namespace or a namespace becomes one key, pruning keeps the old translations until all replacements can be written. A failed translation can be retried with the same command. Unknown target keys remain in every locale unless explicitly pruned. An unreadable or malformed output file fails before provider requests; it is never treated as an empty catalog.

For example, German source `{ "save": "Speichern", "cancel": "Abbrechen" }` and English output `{ "save": "Save changes" }` become `{ "save": "Save changes", "cancel": "Cancel" }` in missing mode. A later German edit does not replace the present English wording. A present `"cancel": ""` stays empty and is reported by QA.

The [CI guide and inactive workflow templates](ci-translation.md) cover trusted secrets, budgets and partial-result artifacts. Both CI recipes below fill missing messages only. Configure `sourceLocale: 'de'` and the intended `targetLocales`, inject `ANTHROPIC_API_KEY` through the CI secret mechanism, then run:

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

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Success |
| 1 | The work failed: pending or failed values, provider errors, deadline exceeded, write conflicts, recovery, `qa` errors, a failed write (`WRITE_FAILED`), a `fatal` stop of translate or review (for example a missing review model), partial review, adopt or import, a `lock merge` diagnostic with severity error, internal errors. `lock merge` with entry conflicts alone exits 0; the Git merge driver exits 1 on conflicts |
| 2 | Invalid config/options/source/output, unsupported or invalid lock, unresolved required environment reference, invalid budget, missing provider/key, subscription setup failure, or a recorded Message Batch that needs `--batch`, `--batch-adopt` or `--batch-discard` |
| 3 | `--check`: unresolved work was found. `--ci`: something was translated |
| 4 | Run stopped by quota, plan limit, or budget, including an estimate over budget or missing price data with a cap, or by `--batch-timeout` while the batch still runs |
| 129, 130, 143 | Stopped by SIGHUP, SIGINT (also a cancelled provider picker) or SIGTERM |

On the first signal, translate, review and recover stop gracefully and keep finished work; a second signal exits at once. Read-only commands exit at once; adopt, merge, import, qa and `glossary suggest` finish their write first.

A write interrupted by a crash or a hard kill leaves a transaction journal. The next command refuses to run with `RECOVERY_REQUIRED`. `lexaflow recover --dry-run` shows the journal and its files; `lexaflow recover` finishes or rolls back the write (`--json` for one result object). It accepts journal files below the working directory and the configured `outputDir`, and refuses any other path.

Dry pending work alone is not failure. Missing-only success does not certify existing values as valid or fresh; run QA separately. Status is descriptive and exits successfully despite missing or stale values. Validate is lock-independent and exits 2 for invalid source/config/present-output structure. Cancellation and deadline results retain partial counters; pre-result stops use safe `CANCELLED` or `DEADLINE_EXCEEDED` errors. Watch shutdown cancels queued work and awaits active requests and watcher cleanup; subscription process limits are described in [Subscription providers](ai-providers.md#subscription-providers-experimental).

`--json` emits one result object on stdout for translate, status, QA, review, adopt, validate, import, lock merge, lock setup-git, recover, `glossary suggest`, and `provider --list`. Logs go to stderr. A fatal pre-result failure, including unknown flags or malformed config, emits one object such as:

```json
{"error":{"code":"INVALID_OPTIONS","message":"Unknown command option."}}
```

Validate issues carry `rule`, `key` and `message`. A diagnostic for a present target value also carries `locale`, `file` (relative to the working directory) and, when it concerns one plural form, `form` (zero-based). The text output prints the locale after the rule: `[error] [MESSAGE_FORMS_INVALID] [fr] out/fr.json:demo.section.item: ...`.

When work partially completes, the normal result carries safe errors/diagnostics and a nonzero exit; a second error object is not appended. Provider listing retains its own established shape. `--json --watch` is refused until an event protocol exists.

Runtime action/status counters and IDs count emitted groups; provider translation requests keep source EntryIds. Translate adds `toTranslate`, `protected`, `untracked`, `invalid`, `sourceFilesWritten`, and `diagnostics`; status retains `totalKeys`/`locales` with additive counters/diagnostics. `reviewFlagged` and `batchSizeChanges` remain provider-row telemetry, not fabricated group counts. Review uses one complete runtime group per standalone request item and returns GroupIds in `correctedIds`. Consumers should tolerate additive fields and preserve unknown monetary measurements rather than treating them as zero.

### Possible charges after an interrupted translation

A synchronous translation records that it may have contacted a provider before dispatch. A killed process, cancellation, or disconnected request with an unknown final charge can leave this local receipt next to the project lock. If you see `PROVIDER_COST_UNKNOWN`, run `lexaflow recover --dry-run --json` to inspect the pending work, then `lexaflow recover` to finish any interrupted file transaction. Check the provider's usage before running `lexaflow recover --acknowledge-provider-cost`. This clears the receipt and permits another translation. It makes no provider call. Work missing locally can incur a second charge. Message Batches use their own recorded batch ID and resume commands. Reading saved results is safe to repeat. A synchronous retry or review following a batch can also leave a charge receipt.
