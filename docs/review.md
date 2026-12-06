# Repairing flagged values

This page covers `lexaflow review`, the review memory in the lock file, and the flagged review pass during `translate`.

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
| `--verbose`, `--quiet` | More or less log output |
| `--config <path>` | Config file path |
| `--provider <name>`, `--ai-provider <name>`, `--ai-model <id>` | Adapter, AI provider and model for this run, as in `translate` |

What is sent:

- Findings of `glossary`, `unchanged`, `length`, `capitalization`, `encoding`, `quotes`, `invisible`, `script`, `alphabet`, `inconsistent` and `plural-forms` with severity `warning` or `error`, and `leftover` findings at any severity except `off` (as in the [flagged review pass](#reviewing-only-flagged-items)).
- `info` findings of the other checks only when the check is named with `--checks`: `--checks inconsistent` sends the `inconsistent` findings at their default `info`, `--checks unchanged` also sends values that most other locales keep unchanged (international words), and `--checks length` sends `length` findings at their default `info`. A default run stays focused on likely errors; raise `qa.severity.inconsistent` to `warning` to include `inconsistent` in every run.
- `--min-severity warning` sends only findings of severity `warning` or `error`, also for named checks and for `leftover`. `review --checks unchanged --min-severity warning` reviews the likely untranslated values without the international words.
- Values with a `placeholders`, `literal` or `pipe-plurals` finding are never sent: review cannot repair them safely. Rerun them with `translate --force --keys`. They are counted as `structural`, as are values whose placeholders do not match the source.
- Never values of a [hand-written locale](adopting.md#hand-written-locales); they are counted as `handWritten`.
- The target lock must match the current input and the whole output value. Review skips and counts groups with missing or stale lock data, external edits, or human/baseline/adopted values. If a recorded meaning conflict is the only reason a group is pending, `ai.reviewMeaning: true` lets review retry it when it has a selected QA finding.

The review model gets the flagged review prompt whatever `ai.review` is set to: a flag can be a false positive, and only what a real flag points to may change. Values with the same source and context but different existing translations are reviewed as separate items. Corrections preserve placeholder multiplicity, literals, linked messages and required plural forms. Only runtime-proven singleton count slots may omit their count token; a collapsed wording for every count retains it. Invalid or source-echoing corrections are dropped and the old value stays. Placeholders keep their place also when the existing value orders them differently from the source.

The built-in AI protocol explicitly confirms unchanged IDs. Missing, duplicate or conflicting response IDs never create acceptance, and truncated/refused/interrupted responses are withheld even when their JSON looks complete. If you inject a custom model, return both `corrections` and `confirmedIds`, with every requested review ID appearing exactly once across those lists.

A correction is written to the output file, and the lock gets the hash of the new value, so `translate --check` stays at 0 pending and the next `translate` does not translate the value again. Files without a correction are not written.

The report lists per locale the values with findings, reviewed, corrected, unchanged, dropped corrections and failed values, and the skipped counts (`adopted`, `pending`, `drifted`, `structural`, and `reviewed` for values the [review memory](#review-memory) skips), followed by the usage table. `engine.review()` and `--json` return the same fields, plus `toReview` (values left after the skips) and `notSent` (values of `toReview` not sent because the run stopped). `reviewed` counts only values that were sent: it is 0 with `--dry`, after a stop before sending, and for locales a stop never reached.

## Review memory

The lock remembers what the reviewer accepted, so a second `review` run does not send the same values again. Per group and locale, target `reviewed` state stores a whole-value hash, policy hash, and accepted checks; the target input hash must also match current input. A value the reviewer left unchanged gets the checks of the flags it was sent with. A corrected value gets the checks that still find something in the corrected text. Values whose correction was dropped, values in a failed request and values not sent get no entry. A later review of the same value adds its checks, so `review --checks unchanged` followed by `review --checks glossary` accepts both; a review of a changed value replaces the entry. With `--baseline`, only the checks that were sent are accepted.

The next `review` skips a value when the reviewer already accepted every selected check for the current value, and counts it as `skipped.reviewed`. Otherwise it sends only the flags of the checks that are not accepted yet. A hand edit, a new finding of another check (for example after a glossary change or a stricter `qa.severity`), a changed source or a different new translation makes the value eligible again. `--recheck` ignores the memory and sends every flag, and a dry run reads it but writes nothing.

The flagged review in `translate` (`review: 'flagged'`) uses the same memory: it does not send flags the reviewer already accepted for the new translation, and it writes what the reviewer confirms or corrects. So a value it flagged and confirmed does not fail `qa --since` afterwards. `qa` hides warnings the reviewer accepted, see [Checking the output](qa-checks.md#checking-the-output).

Use `review --recheck` to bypass valid acceptance for selected QA findings. Guidance/QA policy changes invalidate relevant acceptance automatically without scheduling translation. Unflagged values still need deliberate scoped force for a style refresh.

When to use which:

- `review` for values that `qa` flags: a glossary term, a word left in the source language, wrong capitalization. Good values stay byte-identical.
- `translate --force --keys <pattern>` for structural problems (placeholders, plural forms) or when you want new translations of a whole area. It translates from scratch and rewords values that were fine.

Each batch of reviewed values uses one review request. With `ai.reviewMeaning: true`, recognized constraints can add an independent reading request. If the response omits readings, LexaFlow requests the missing IDs once. With translation retries enabled, a verified contradiction or inconsistent decision can trigger one additional review of the affected items.

All requests use `ai.reviewModel` or fall back to `ai.model`. Failed attempts can incur charges. Use `review --dry` to see how many values would be sent (`toReview`) and their estimated cost. The run exits with code 4 if the estimate exceeds the cap. If the run reaches the cap partway through, it keeps corrections already written. The `review` command requires the `ai` adapter and exits with code 2 for `deepl`.

## Reviewing all translations

During `translate` with `review: true` and meaning checks off, LexaFlow reviews distinct source messages separately when they produce identical translations. This can add requests after the estimate. The budget cap still applies to every request.

## Reviewing only flagged items

`review: 'flagged'` reviews only the items that need it. After every batch of a locale is translated, the warning checks of [`qa`](qa-checks.md#checking-the-output) run on each translation: glossary term missing, value unchanged, length ratio outlier, capitalization mismatch, mis-decoded characters, letters of a foreign script, letters outside the target language's alphabet, unpaired quotes and invisible characters. Checks with severity `off` or `info` are skipped, so length outliers are flagged only when `qa.severity.length` is `warning` or `error`.

The [`leftover` check](qa-checks.md#checking-the-output) also flags items: a translation that keeps words of the source language (`Edit Lieferung` for `Lieferung bearbeiten`). It is one exception to the severity rule: it flags at any severity except `off`, also at its default `info`. As a CI gate `leftover` is noisy, so it defaults to `info`; as a review trigger a false positive costs only one review item. Its word list is built before the run from all source values and the existing outputs of the locale, and words that most other target locales of the run keep in the same entry count as names. Set `qa.severity.leftover: 'off'` to keep it out of the review.

The [`inconsistent` check](qa-checks.md#inconsistent-translations) is the other exception: a new translation that differs from the majority translation of its source in the existing output is flagged at any severity except `off` (`lexaflow review` sends `inconsistent` at `info` only with `--checks inconsistent`). An unchanged translation that most other target locales keep unchanged too is `info` (see [Unchanged values](qa-checks.md#unchanged-values)) and is not flagged; one whose source is translated elsewhere in the locale is flagged with that translation.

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

### Meaning conflicts during translation

To try experimental checks for deadlines, negation, permissions, obligations, exceptions and numeric limits, set `reviewMeaning: true` in your existing `ai` config. It defaults to `false`. During translation the checks run with `review: true` or `review: 'flagged'`. The standalone `lexaflow review` command also uses them on selected QA findings.

When the reviewer cannot resolve a contradiction, LexaFlow reports `MEANING_UNRESOLVED` with the key, locale and constraint. The group stays pending. Existing output stays in place. A new group gets output when it passes.

The reviewer tests sensitive wording with a concrete example and reports whether the same claim is true in the source and translation. For recognized deadlines, permissions, obligations, conditions and negations, a separate request reads each distinct source, translation and proposed correction in isolation. LexaFlow compares the readings and keeps the original if a proposed change fails that comparison and the original passes. Built-in checks also catch some explicit clock and numeric boundary changes and polarity changes in send actions across German, English, Polish, and Japanese. With `review: 'flagged'`, a recognized contradiction triggers a review. Other checks in flagged mode apply to the items selected for review. With review disabled the guard makes no calls.

Run `pnpm exec lexaflow translate --check --json` to find pending groups. A conflict recorded for an existing output has the pending reason `meaning`. It stays pending with default AI review, including `--force`. In flagged mode, skipping a group leaves its recorded conflict open. A new group without a previous output has no lock target to carry a conflict and stays pending as `missing`.

To retry a recorded conflict, check the source and its context, set both `ai.review` and `ai.reviewMeaning` to `true`, then rerun `translate`. If the group has a QA finding, you can also run `lexaflow review` with `ai.reviewMeaning: true` and select that finding. To keep wording you have checked yourself, adopt the reviewed output.
