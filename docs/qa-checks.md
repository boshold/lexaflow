# Checking the output

This page covers `lexaflow qa`, the offline checks of the output against the source, and how to configure them.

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
| `pipe-plurals` | error | vue-i18n and nuxt-i18n: the number of `|` forms differs from the expected count for `output.pipePlurals` (`'source'`: the source count; `'cldr'`: the target locale's categories; a [count message](source-hints-and-plurals.md#count-messages) with a one-form source: the categories or one form) |
| `plural-forms` | warning | vue-i18n and nuxt-i18n, a value with two or more `|` forms: a form has fewer sentences than another form, its text is shorter than `qa.pluralForms.minLengthRatio` (default 0.4) of the longest form, or its placeholders differ from the other forms. A form whose category matches exactly one integer (`one` in English or Czech, a leading `zero`, `two` in Arabic; not `one` in Russian, which also covers 21) may leave out the count and be short. Checked only when the number of forms is right. Differences the source's own forms show (a pipe between two alternative texts, a dash as the zero form) are not reported. With `'cldr'`, a locale whose app uses vue-i18n's default 2-form rule (first form for 1, second for 0 and 2 or more) gets findings on a correct first form that leaves out the count (French `1 parapluie | {count} parapluies`, since CLDR `one` covers 0 and 1 there); lower the check for that locale with `qa.severity: { 'plural-forms': { fr: 'info' } }` |
| `max-length` | error | The output is longer than the source's `$maxLength` |
| `empty` | error | The output is empty |
| `glossary` | warning | A source value contains an `ai.glossary` term for the locale, but the output does not contain its translation. A key inside a longer key that matches the same text does not count there ([Overlapping glossary keys](glossary-and-notes.md#overlapping-glossary-keys)). Case-insensitive, whole words; each word of the translation may end differently, with limits per language group of the target locale. By default, words of five or more letters may lose up to two final letters (the stem keeps at least four), and any word may then carry up to three more letters. German (de) keeps the whole word and takes only case and plural endings (`-e`, `-en`, `-n`, `-s`, `-es`, `-er`, `-ern`, `-nen`, `-ns`, `-ens`), so `Kerbe` matches `Kerben` but not `Kerbung` or `Kerbholz`. Slavic languages (cs, sk, pl, ru, uk, bg, hr, sr, sl) may carry up to four more letters and drop a vowel before the final consonant (`hrnek` matches `hrnku`, `pytel` matches `pytle`; `kočka` does not match `kočár`). Agglutinative languages (tr, fi, hu, et) may carry up to eight more letters (`kitaplık` matches `kitaplıktan`). Words of three letters or fewer take up to three more letters in every language except German (`fox` matches `foxes`). So plurals and case endings count (`manzana` matches `Manzanas`, `mesa redonda` matches `mesas redondas`, `chata` matches `chatě`, `лодка` matches `лодки`). Changes inside the stem, such as `pes` to `psa`, are still reported |
| `unchanged` | warning | The output equals the source, for values with at least four letters. Ranked by evidence, see [Unchanged values](#unchanged-values) |
| `length` | info | Output to source length ratio outside 0.3 to 3, for sources of 10 or more characters |
| `capitalization` | warning | The output starts with an upper case letter where the source starts lower case, or the other way round. Values that start with a placeholder, an abbreviation (`ABC`, `XL`) or a code with a digit (`X200`), and scripts without case are skipped |
| `leftover` | info | The output still contains words of the source language, see [Source-language leftovers](#source-language-leftovers) |
| `inconsistent` | info | The same source text has a majority translation in the locale and this value differs from it, see [Inconsistent translations](#inconsistent-translations) |
| `encoding` | warning | Mis-decoded text: C1 control characters (U+0080 to U+009F), the replacement character U+FFFD, or 2 to 4 adjacent characters that, written back with a single-byte code page (Windows-1252, Windows-1250, ISO-8859-2, Windows-1251, Windows-1253, ISO-8859-7, Mac Roman, Mac Central European), are the UTF-8 bytes of one letter or typographic punctuation mark (`Ã¶` for `ö`, `ĂŠ` for `é`, `Γ©` for `é`, `â€™` for `’`, `Р¶СѓРє` for `жук`, `√©` for `é`, `ńĪ` for `ı`). The letter must be a Latin letter or a letter of the target language's alphabet. Cyrillic and Greek words contain such pairs by chance (Ukrainian `Рік`: `Рі` is `г` read as Windows-1251), so a pair of the locale's own code page counts only after a lower-case letter (`приРІет`) or next to another pair, in both cases only when led like a mis-decoded letter (`Р` or `С` in Cyrillic, `Ξ` or `Ο` in Greek; a unit such as `кВ` before `»` is not flagged), with three or more characters, or, in Cyrillic, when the value has two pairs led by `Р` or `С` whose second character is not a letter of the alphabet, a no-break space, a soft hyphen or `®` `™` `©`, one of them not a quote or dash; `«СССР»`, `Рівень` and `ПРІОРИТЕТ` are not flagged. Romanian `Ă` before closing punctuation (`…`, `’`, `”`, `»`) is a letter, and in `ro` a sequence led by `Ă` (before a no-break space, a soft hyphen or a cedilla `ş`) counts only after a lower-case letter. Not reported when the source has a mis-decoded sequence too. Not found: text that lost bytes on the way (a single stray `È` or `Ä` left inside a word), since there is nothing to write back, and in Cyrillic and Greek locales a single garbled letter at the start of a word (also in an all-caps word), which looks like a real word. Rare correct all-caps words are reported (for example a Ukrainian caps word with the `РІ` pair twice in a row, or one ending in `-РІС` glued to a dash); they are not rejected when written, and can be confirmed with `lexaflow review`. A model answer rejected for mis-decoded characters is first repaired: each sequence that, written back with Windows-1252 (also Latin-1), Windows-1250 or ISO-8859-2, is the UTF-8 of one letter or mark is turned back into it, and a plain space after a lead character stands for a lost no-break space byte (`Ă ` for `à`). Correct characters next to them stay. The repaired answer is kept only if it passes every check; otherwise it is retried. A sequence is repaired only when Windows-1252 (also Latin-1), Windows-1250 and ISO-8859-2, as far as each can write it, all read the same character: `Ă©` is `é` in both Central European pages, but `ĂŠ` is `Ê` in one and `é` in the other, so it is never repaired. Other Latin code pages (ISO-8859-3, -4, -10, -13, -14, -15, -16, Windows-1254, -1257, -1258, Mac Roman, Mac Central European) are never repaired through, but a sequence one of them reads as another letter of the target language is left alone (`ÃŠ` is `Ê` in Windows-1252 and `æ` in ISO-8859-15). The repaired character must be a letter of the target language's alphabet or a typographic mark, and must fit its word's case (no lower-case letter inside capitals, no capital after a lower-case letter); for a language whose alphabet is not known, nothing is repaired. The repair is all or nothing per value: if anything that could still be a mis-decoded sequence is left in the answer or the result, the value is retried instead. Never repaired, so such an answer is retried as before: a sequence whose characters are all letters of the target language's own alphabet (Slovak `PÄŤ`), a sequence that would put a lower-case letter between upper-case letters (`DEVč`), and in `ro` and `vi` an `Ă` before a space, no-break space, soft hyphen, dash or letter. Where the alphabet is not known, every letter counts as its own. The summary prints `Repaired encoding <locale>: N` |
| `alphabet` | warning | Letters outside the target language's alphabet inside a word: a look-alike from another Unicode block (`StraƟe` with U+019F for `ß`) or a garble no single code page explains (`maÃŪtre` for `maître`). ASCII and Latin-1 letters (`é`, `ñ`, `ø`, `ß`) are accepted in every Latin, Cyrillic and Greek locale for names and loanwords; letters beyond them must belong to the language (`ł` in `pl`, `ř` in `cs`, `ğ` in `tr`, `ș` in `ro`; in Cyrillic locales Russian letters plus the language's own, such as `ї` in `uk`). Letters of that base which a language or region does not write are reported too, since they mark a sibling language: `ы`, `э`, `ъ`, `ё` in `uk`, `ы`, `э`, `ё` in `bg`, `и`, `щ`, `ъ` in `be`, the Russian-only letters in `sr` and `mk`, and `ß` in `de-CH` and `de-LI`. Letters of other scripts are left to `script`. Only locales whose alphabet is known are checked (most European Latin-script languages, `ru`, `uk`, `be`, `bg`, `sr`, `mk`, `kk`, `ky`, `mn`, `tg`, `el`); `vi` and other locales are not. A word that the source contains or that is a `qa.alphabet.allow` entry is not reported, and a letter inside any entry is allowed, so a name such as `Dvořák` in a German value is reported only when the source does not contain it; an inflected form (`Dvořáks`) is not a word of the source, so add the name to `qa.alphabet.allow`, which allows its letters in every word. Not reported when the value already has an `encoding` finding. Never rejected when written; it flags the value for the [flagged review pass](review.md#reviewing-only-flagged-items) |
| `quotes` | warning | Unpaired double quotes: the value has an odd number of double quote marks (`"` `“` `”` `„` `«` `»`, counted together, since a localisation may swap one kind for another) where the source has an even number, for example a stray quote at the end (`Ouvrages empruntés"`). A quote between two letters is part of a word (Hebrew `צה"ל`) and not counted; a source with an odd number is not checked. A bare inch or quote mark in a value whose source has none (`12"` added to a size) is reported too, by design; set `qa.severity.quotes: 'off'` if your values use it. New model output with unpaired quotes is retried. The check is not part of the review policy hash unless its severity is changed |
| `invisible` | warning | Zero-width characters the source does not have: U+200B (zero-width space), U+FEFF (byte order mark) and U+2060 (word joiner) in any locale, U+200C and U+200D (zero-width non-joiner and joiner) only in Latin, Cyrillic and Greek locales, since Arabic-script and Indic languages need them in their spelling. In new model output, U+200B, U+FEFF and U+2060 are removed without a retry (unless the source has them), and a joiner the check reports is retried. Like `quotes`, the check joins the review policy hash only at a severity other than its default |
| `script` | warning | Letters of a script the target locale does not use, by the locale's script (`Intl.Locale` maximized: `ja` is Han, Hiragana and Katakana, `ko` is Hangul and Han, `zh` is Han; Latin letters are allowed everywhere), such as `保存` in a Czech value or a Cyrillic `а` in `cаfé`; and words that mix Latin and Cyrillic letters (`Пpивет` with a Latin `p`). Placeholders and literals are skipped, and a word that the source contains or that is a `qa.script.allow` entry is not reported. A Latin `x` between Cyrillic dimension letters (`ЛxМxН`) is reported; add such words to `qa.script.allow`. The script comes from the locale code, so a locale whose app uses another script than the default (`uz`, which defaults to Latin; plain `sr` in an app written in Latin; `zh-TW` text with Bopomofo) or a Greek letter as a unit sign is reported, and rejected when written, until the locale code has the script subtag (`sr-Latn`, `uz-Cyrl`) or `qa.script.allow` has the letters |
| `uxxxx`, `control`, `entity` | warning | Escaped code points (`\u00e9`), control characters and HTML entities (`&amp;`) the source does not have |
| `artefact`, `duplicate`, `truncation` | info | Answer artefacts the source does not have (markdown, a label before the translation, wrapping quotes, a note in parentheses), a repeated word or the whole text given twice, and a value that ends mid-sentence where the source ends with a full stop |

Severities are `error`, `warning` and `info`. `info` findings are listed but never fail a run.

Values without output are counted but not linguistically checked (`status` reports them). `$raw` skips linguistic QA, but structural syntax/layout validation still applies. The text output starts with a summary of finding counts per locale and check, then lists at most 20 findings per check (`--limit <n>` changes the number, `--all` lists every finding). The `source:` line shows the value as written in the source file, with the default `{{ }}` placeholder delimiters; messages and `target:` lines of a vue-i18n or nuxt-i18n output use `{ }` (see [`interpolation`](configuration.md#files-and-locales)):

```text
        placeholders  glossary  capitalization  length
es                 1        14               3      41
fr                 0         9               2      37
Total              1        23               5      78

placeholders (error, 1)
  [es] admin::orders.greeting: placeholder {name} missing
    source: Hallo {{name}}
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

Findings that `lexaflow review` already accepted (see [Review memory](review.md#review-memory)) are hidden: they are not listed, not counted in `errors`, `warnings` and `infos`, and never fail `--baseline` or `--since`. `--include-reviewed` lists them in terminal output again; JSON retains their count in `reviewed`. This applies only to warnings and infos of the reviewed checks (`glossary`, `unchanged`, `length`, `capitalization`, `encoding`, `script`, `alphabet`, `leftover`, `inconsistent`, `plural-forms`, `quotes`, `invisible`) whose check the reviewer accepted for the same whole value, current input, and guidance/QA policy. Errors are never hidden. `--json` always contains them, with `reviewed: true`, and counts them in `reviewed`.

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

`unchangedAllowlist` entries are compared with the source value as written in the source file, also in the flagged review pass, so entries with placeholders such as `{{count}} PDF` work.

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

## Source-language leftovers

`leftover` finds outputs that are partly untranslated: `Modifier la Lieferung` for `Lieferung bearbeiten`. It needs no word list. For each target locale it builds the set of source-language words from all source values of the project:

- Words with at least `qa.leftover.minLength` letters (default 5), split on anything that is not a letter, including `_`, digits and camelCase (`Uebersicht_Auftraege` and `uebersichtAuftraege` are two words each). URLs, e-mail addresses, paths and file names are removed first.
- Lower case; `ä`, `ö`, `ü`, `ß` and `ae`, `oe`, `ue`, `ss` count as the same letters (`Übersicht` matches `Uebersicht`).
- For German sources, the endings `-en`, `-er`, `-es`, `-e`, `-n` and `-s` are stripped (stem of at least 4 letters), so `Lieferungen` matches `Lieferung`. English sources strip `-es` and `-s`.
- Left out: words that the locale's outputs use where their source does not have them (homographs and words of the target language, such as `Maximal` in French or `Status` in Turkish), words of `qa.unchangedAllowlist` entries, glossary terms whose translation equals the term, and `qa.leftover.ignore`. A term that the outputs keep every time it occurs in the source is still reported.

An output is reported when it keeps a word of its own source with the same case (a capitalized source noun that appears lower case in the output is usually a word of the target language). With two or more other target locales, a word that at least half of them keep for the same entry counts as a name or an international word and is not reported. This also hides a real leftover: a source term that most locales keep untranslated for the same entry is treated as a name.

The check is a hint, not a proof, so its default severity is `info`: names that are translated in some locales and kept in others show up too. Add them to `qa.leftover.ignore` or the glossary, or raise the check with `qa.severity.leftover: 'warning'` once the list is clean. An output that equals its source is reported as `unchanged`, not as `leftover`.

The word set always comes from every entry of the locale, also with `--keys`, so a baseline written with or without `--keys` holds the same `leftover` findings for the same keys. Adding or changing other entries can still add or remove `leftover` findings for unchanged values, because the set changes.

## Unchanged values

Most unchanged values are words that are the same in both languages (`Status`, `Dashboard`, `Login`). The few that were really left untranslated hide among them, so `unchanged` looks for evidence:

- Same locale: when other values with the same source text are translated in this locale (one translation that is not the source, used by at least two values), the finding stays a warning and names that translation: `same as the source; the same source is translated as "Übersicht" in 5 other values`. This one wins over the next.
- Other locales: when at least half of the other target locales with a value for the entry keep it unchanged too, and there are at least three of them, the value is probably an international word. The finding becomes `info`: `same as the source (also in 8 of 9 other locales)`. `qa.unchanged.internationalShare` sets the share (default 0.5); `1` turns this off. Target locales in the source language do not count.
- Otherwise the finding is as before, with the severity of `qa.severity.unchanged`.

`qa.unchangedAllowlist` still wins over both, and `qa.severity.unchanged: 'off'` turns the check off. The other-locale evidence reads the output files of all target locales, also when `leftover` is off. The text summary counts the `info` findings in the info total; `--json` has the same fields, only severity and message change.

## Inconsistent translations

`inconsistent` finds values whose translation differs from the one most other values of the same source text use in the locale. Values are grouped by source text (without placeholders); entries with a different `$context`, plural form or context variant are separate groups, because a different context can need a different translation. Translations count as equal when they differ only in case, spacing or trailing punctuation.

The most frequent translation of a group is the reference when it occurs at least `qa.inconsistent.minOccurrences` times (default 3) and at least twice as often as the variant. Each variant then gets `same source is translated as "Änderungen speichern" in 4 other values`; the reference values and groups without a clear majority get nothing. A variant can be right (gender agreement, a word with two meanings), so the check defaults to `info`. Send the findings to the review model to align the variants or keep the justified ones:

```sh
pnpm exec lexaflow review --checks inconsistent --dry
pnpm exec lexaflow review --checks inconsistent --locales es
```

The flagged review pass in `translate` also flags a new translation that differs from the majority translation of its source in the existing output.

## Working through qa findings

1. Structural errors (`placeholders`, `literal`, `pipe-plurals`, `max-length`, `empty`): repair and adopt intentional human wording, or deliberately use scoped `translate --mode incremental --force --keys <pattern>`. Force preserves human/baseline values unless replacement is explicit.
2. `unchanged` warnings: likely untranslated values. Add real names and codes to `qa.unchangedAllowlist`, then check the cost with `lexaflow review --checks unchanged --min-severity warning --dry` and run it without `--dry`. `--min-severity warning` leaves out the international words (`info`).
3. `leftover`: add missing glossary terms or `qa.leftover.ignore` entries (see the word list after the summary), then `lexaflow review --checks leftover`.
4. `glossary`: `lexaflow review --checks glossary` inserts the terms.
5. `inconsistent`: `lexaflow review --checks inconsistent`; add a glossary term when two domain words compete.

The [review memory](review.md#review-memory) keeps findings the reviewer accepted out of later runs and out of `qa`.
