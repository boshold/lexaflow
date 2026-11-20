# Migrating to 0.9

One section per breaking change. Each says what changed and what to do.

## Exit codes

| Code | Meaning |
| ---- | ------- |
| 0 | Success |
| 1 | The work failed: pending or failed values, provider errors, deadline, write conflicts, recovery, QA findings, `WRITE_FAILED`, a `fatal` stop of translate or review, adopt with invalid values, import or `lock merge` with an error diagnostic, internal errors. `lock merge` with entry conflicts alone exits 0; the Git merge driver exits 1 on conflicts |
| 2 | Usage or configuration error |
| 3 | `--check` found unresolved work, or `--ci` translated something |
| 4 | Stopped by quota, budget or `--batch-timeout`; finished work is kept |
| 129, 130, 143 | Stopped by SIGHUP, SIGINT, SIGTERM |

Before 0.9 several failures exited 3. Treat 1 as failure and 3 only as "`--check` found work".

## Config sources

`extends`, `$env`, `$development` and `$production` sections and `.lexaflowrc*` files now fail with `CONFIG_LOAD_FAILED`. Config in `package.json` is no longer read.

Move shared settings into a module, import it in `lexaflow.config.ts` and spread it:

```ts
import shared from '../shared/lexaflow.shared'
export default defineConfig({ ...shared, targetLocales: ['de', 'fr'] })
```

Use `lexaflow.config.local.*` for per-machine settings.

## Config types

Config types are derived from the zod schemas. `LexaflowConfig` is the resolved config: every default is present, so objects built by hand need `handWrittenLocales`, `translation.mode`, `translation.humanEdits`, `validation.linkFallbackLocales` and `validation.htmlMessages`. Type what users write as `LexaflowConfigInput`, or build the resolved config with `resolveConfig()`.

`LoadConfigOptions.overrides` is a `LexaflowConfigInput` and is deep-merged. New `defaults` sit below the config files.

## Hand-written locales

In `handWrittenLocales`, adopted (`baseline`) and accepted (`human`) values are no longer translated again when the source changes (#98). They stay as written and are reported:

- `status` and the translate summary show them as outdated hand-written values (`outdatedProtected` in JSON).
- A `HAND_WRITTEN_OUTDATED` warning names the locale.
- They do not make `translate`, `--check` or the Nuxt build fail.

Update such values by hand, then run `lexaflow adopt` for the locale. Machine values are still refreshed.

## `--reset-lock` scope

On a readable lock, `--reset-lock` now resets only the locales selected with `--locales`. To reset everything, run it without `--locales`.

## Estimate and `--max-cost`

The estimate now counts output, review thinking and schema tokens, so `--dry` shows higher numbers. It prints a range (low, mid, high). `--max-cost` checks each request against the high end, which is 1.3 times the estimate until earlier runs calibrate it. Raise `--max-cost` if runs that fit before now stop.

## Review errors and the `fatal` stop

A wrong `reviewModel` or a rejected key during review fails the run instead of skipping review with a warning. With `review: 'flagged'`, translations are written and locked first; the run then stops with reason `fatal` and exit 1. Fix the review model or its credentials and run again.

## Watch signals

The library's `watch()` no longer installs SIGINT and SIGTERM handlers. Pass `handleSignals: true` to keep the old behaviour, or stop the session yourself. The CLI and the Nuxt module handle this for you.

## DeepL locale mapping

DeepL targets are mapped to the variants DeepL supports: `zh-TW`, `zh-HK` and `zh-MO` to `zh-HANT`; `en-AU`, `en-CA`, `en-NZ`, `en-IE` and `en-IN` to `en-GB`; other `pt-*` to `pt-PT`; Latin American `es-*` to `es-419`; `de-CH` and `de-LI` to `de-CH`; `no` to `nb`. An unsupported locale or an invalid `formalityPerLocale` entry is now a config error before any request. Check the output of such locales once after upgrading.

## Subscription provider timeout

`claude-code` and `codex` requests time out after 15 minutes and retry a timeout once. They are not supported on Windows and fail at start. Set `ai.requestTimeoutMs` to change the timeout.

## Calibration file

Runs write `.lexaflow-calibration.json` next to the lock. It is local run data: add it to `.gitignore` (`lexaflow init` and `lexaflow lock setup-git` do this). Set `ai.calibration: false` to turn calibration off.

## Plural and plain batches

Plural and plain messages are now sent in separate batches. Recorded Message Batches and prompt-cache prefixes of mixed batches miss once after the upgrade and are sent again. The lock is not affected, so nothing is translated twice. Finish or cancel open Message Batches before you upgrade if you want to avoid the one re-send.

## `qa` in CI

`qa` has three new warning checks (`uxxxx`, `control`, `entity`). They can report values that are already stored and fail a `qa` step. Fix the values, or lower a check with `qa.severity.<check>`.
