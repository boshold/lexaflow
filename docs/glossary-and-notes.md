# Glossary, term notes and instructions

This page covers the guidance the AI adapter sends with each request: custom instructions, term notes and the glossary.

## Custom instructions per locale

`customInstructions` also accepts a map. The `'*'` list goes to every locale; a locale's own list is added after it, only in requests for that locale:

```ts
customInstructions: {
  '*': ['Keep the tone short and neutral.'],
  es: ['Keep the capital letter of glossary terms that form a whole label.'],
  pl: ['After numbers, use the noun form that fits the number.'],
},
```

The list form is unchanged. With per-locale entries, each locale gets its own instructions and prompt cache key, in the translation and review passes and in the `--dry` estimate.

## Term notes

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

- The term and a plain form match as whole words with the endings the source language allows, as in the target side of the [`glossary` check](qa-checks.md#checking-the-output) (`mouses` matches `Mouse`, `Schlosses` matches `Schloss`). A term or form of three letters or fewer matches as a whole word only, also in German (`Pin` does not match `Pine` or `pins`, `Ast` does not match `Astes`); list its inflected forms as plain forms (`Äste`).
- German takes only case and plural endings (`-e`, `-en`, `-n`, `-s`, `-es`, `-er`, `-ern`, `-nen`, `-ns`, `-ens`), so a derivation such as `-ung` or a longer compound does not match.
- Irregular and umlaut plurals do not match the term; list them as plain forms (`Mice`, `Schlösser`).
- A form that starts with `*` matches the end of a longer word, with the same endings: `*schloss` matches `Türschloss` and `Türschlosses`, the term as the head of a compound. A form that ends with `*` matches the start of a word: `Schloss*` matches `Schlossfalle`. `*` alone or inside a form is a config error.
- When the notes of two terms match the same word, only the longer match counts: `Fahrradschloss` gets its own note and not the one of `Schloss`. The note of `Schloss` is still sent when `Schloss` or another compound occurs elsewhere in the batch.

The request carries each matching note once, under its term, and one rule: follow the notes when choosing the word, never copy them into the translation, and never add a word from a note that the source does not contain. Translate, review, the flagged review and `glossary suggest` requests get them. A request whose batch contains no term is the same as without notes. The `--dry` estimate counts the note tokens.

A note and a glossary entry for the same term are both sent: the glossary fixes the word for a locale, the note explains the meaning for every locale. A longer glossary key covers the note of a shorter term inside it ([Overlapping glossary keys](#overlapping-glossary-keys)).

Write a note as the plain meaning first and put context after "e.g.": `Fruit press (e.g. for apple cider)` instead of `Fruit press for apple cider`. A qualifier that reads like content can end up in the translation (`Kelter reinigen` as "Clean the cider press").

Each matching note adds about 20 to 25 tokens to a batch, and the rule about 50 more once per batch. `customInstructions` go into every request. Prefer a note over a long list of definitions in `customInstructions`.

Adding or changing notes, glossary, style instructions, or formality never makes translations pending. Those edits invalidate relevant policy-bound review acceptance automatically. Review still selects QA findings only, so an unflagged meaning/style refresh requires deliberate scoped translation:

```sh
pnpm exec lexaflow translate --mode incremental --locales en --force --keys '{door.lock,bike.lock_*}' --human-edits preserve
```

Find the keys with `rg -ni 'schloss' i18n/source`. `--keys` takes one glob, including brace alternatives. Force preserves human/baseline values unless replacement is explicitly authorized. `review --recheck` remains available to bypass otherwise valid memory; it does not make review select unflagged values. Source DSL `$context`, `$note`, and `$example` edits do change actual input freshness.

## Overlapping glossary keys

A glossary key does not apply where a longer key's match covers it. With the keys `key` and `car key`, the source "Lost car key" applies only `car key`: the output needs only that key's translation, and the request sends only that entry. Where the shorter key also occurs on its own ("Car key or key card"), it applies too.

The rule holds for the `glossary` check of `qa` (`checkValue`), for the entries sent with translate and review requests, and for the flags of `review: 'flagged'`. Matching is on the source text as written: case-insensitive, whole words, no inflection. Two matches that overlap without one containing the other both apply ("Traffic light pole" with the keys `traffic light` and `light pole`); a third key inside one of them (`pole`) does not. Keys that differ only in case match the same text and both apply.

A longer glossary key also covers [term notes](#term-notes) inside it: with a note for `light` and the glossary key `traffic light`, "Traffic light" does not send the note of `light`. Give the longer key a note of its own when it needs one.

## Drafting a glossary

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

`--dry` prints the term count and the estimate and sends nothing. `--max-cost <usd>` stops before sending when the estimate is above the cap, and caps the requests as in `translate`. Exit codes: 0 with `--dry`, 2 for usage or config errors, 1 when some terms failed or after a fatal stop, 4 when a budget or quota stopped the run.
