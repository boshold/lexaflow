# Existing and hand-written translations

This page covers how to accept translations that already exist (`adopt`) and how to keep locales that people write.

## Start from an existing catalog

Suppose your app loads `i18n/locales/en.json` and `i18n/locales/de.json`. English is the source language. After [installing the CLI](../README.md#install), run `lexaflow init` through your package manager once. Set `sourceLocale` to `en`, `targetLocales` to `['de']`, and `outputDir` to `i18n/locales`. Keep the generated JSON source glob. Import the English runtime file into a new source catalog.

```sh
pnpm exec lexaflow import --format nuxt-i18n --input i18n/locales/en.json --output locales/source/messages.json --locale en
```

Remove the unused sample `locales/source/common.json` if it still contains only the starter messages. Inspect the German catalog and preview how much can be kept.

```sh
pnpm exec lexaflow status
pnpm exec lexaflow adopt --locales de --dry
```

For human or mixed-origin German, apply `pnpm exec lexaflow adopt --locales de`. When English changes, the German baseline stays protected until you review it. For an entirely machine-translated catalog, preview and apply with `--origin machine` instead. The next incremental translation can refresh those values. Adoption updates the lock file and preserves the catalog bytes.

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

Human and baseline values remain protected even with `--force`. Explicit replacement needs `--human-edits replace`, or `--force --include-adopted`. Ordinary adoption needs a supported v8 lock; legacy v6/v7 rebuilding requires the explicit [snapshot and reset procedure](migration.md).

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

This policy overrides force, human replacement, and automatic count expansion. Both standalone and inline review skip the locale; `review` reports `skipped.handWritten`. Status retains `handWritten` and a terminal marker. Hand-written reports use per-target input hashes; there are no entry-wide `outdated` markers.

Missing mode translates only absence and never accepts present values. Dry/check runs never write acceptance. Invalid present strings, wrong plural layouts, numbers, and null stay untouched; QA/validation expose the defects, and malformed JSON stops the command. Orphans remain until explicit incremental `--prune`, just as in other locales.

Removing a locale from the list restores ordinary mode/human policy. Existing human/baseline origin remains protected under preserve; stale values do not become an implicit authorization to replace them. `adopt` remains a deliberate one-off acceptance; the configured policy performs its valid incremental acceptance on each mutating run.
