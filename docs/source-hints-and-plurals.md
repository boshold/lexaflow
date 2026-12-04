# Source hints and plurals

Use plain strings for ordinary messages, including nested JSON values such as `"nav": { "home": "Home" }`. Use `$value` for the text when the same message object also contains metadata or variants.

## Source hints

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

Run `lexaflow validate` to check that `$note`, `$maxLength`, `$raw` and `$countMessage` point to a source message. For example, if the message is `checkout.submit`, a sidecar spelled `checkout.sumbit.$maxLength` produces a `SOURCE_HINT_UNUSED` warning with its file and exact path. These hints apply to the named message, including its plural or gender variants.

The AI adapter checks placeholders, linked messages, empty output, length limits, and required plural forms. Items that fail are retried after the locale's batches, collected into requests of up to 10 items, each with its earlier answer and the problem found. An item that fails again gets requests of its own until `translation.retries` is used up. Echoes keep their own path (see [Echo rejection](ai-providers.md#echo-rejection)), and with `translation.failureMode: 'abort'` items are retried at once.

## Plural generation

Use structured `$zero`, `$one`, `$two`, `$few`, `$many`, and `$other` source forms when the source needs grammatical alternatives. Gender/context variants can contain plural forms; all members of one emitted message must pass before it commits. DeepL translates supplied forms but does not generate missing target forms.

`translation.fillPluralForms` defaults to `true` for i18next and `false` for Vue/Nuxt. Vue/Nuxt expansion beyond a source-count profile requires explicit CLDR mode and matching runtime rules. A named two/few/many layout or unsupported opaque pipe width fails before provider work instead of guessing a mapping.

## vue-i18n pipe plurals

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

### Count messages

A single-form German source such as `{{count}} Dateien ausgewählt` can need multiple English or Czech forms. In CLDR mode (`vue-i18n` and `nuxt-i18n`), a message is count-aware when it has structured or pipe plural source forms, a placeholder named in `output.countVariables` (default `['count', 'n']`) that is not a display-only count label (below), or an existing value in any target locale with valid message syntax, at least two forms and exactly the plural forms of that locale (`pluralForms` and `pluralDecimals` applied). The last signal covers a source without a count placeholder whose count the application passes, for example `"Anhänge"` with a hand-written English `"Attachment | Attachments"`; it does not apply to `$raw` values or to the source-locale output. All target outputs are inspected even with `--locales`, so a run for one locale sees a plural written in another.

Source values in these examples use the default `{{ }}` placeholder delimiters; the vue-i18n and nuxt-i18n output uses `{ }` (see [`interpolation`](configuration.md#files-and-locales)).

```ts
output: { pipePlurals: 'cldr', countVariables: ['count', 'n', 'total'] }
```

A display-only count label stays one form: a value whose count placeholders all stand in the parentheses at its end (`Loans ({{count}})`, `Loans ({{count}}):`, `Loans ({{count}}).`, `Results ({{count}}/{{total}})`) or after its last colon (`Loans: {{count}}`, `Loans: {{count}}.`), with no words in that part. Only a final `:` or `.` may follow the parentheses; `Loans ({{count}})!` or `Loans ({{count}}) today.` is no label (add `$countMessage: false` if it should stay one form). Such a label shows the number and nothing in it changes with the count. As a count message it would get plural forms, and in languages whose `one` form may omit the count (see above) it could render `Loan` for 1, without the number. `Cart ({{count}} items)`, `{{count}} items` and `Shelf {{n}}` stay count messages. An existing target with plural forms is no count hint for such a label.

`$countMessage` overrides the rule for a one-form value: `false` keeps it one form (for example an index such as `Shelf {{n}}`), `true` makes it a count message although the rule would not (for example a label whose words change with the count in a target language, or a value without a count placeholder). `$countMessage: false` on a value with plural forms is a source error.

An existing target with plural forms of a value that is a display-only label is `MESSAGE_FORMS_INVALID`. A machine translation is rewritten as one form by the next `translate`. A protected target (adopted or hand-written) stays as it is and stays invalid until you choose: `translate --human-edits replace --keys <key>` replaces it with one form, or `$countMessage: true` on the source key keeps its plural forms valid.

```json
{
  "library": {
    "shelf": { "$value": "Shelf {{n}}", "$countMessage": false },
    "renewals": { "$value": "Renewals ({{count}})", "$countMessage": true }
  }
}
```

The provider must supply the target set; equal forms may collapse to one wording. A structurally valid one-form value alone does not prove expansion was fulfilled. Matching `count` state or explicit adoption records that acceptance. Missing mode never expands a present value; protected human/baseline and hand-written values also retain their policy. Status exposes `countPending` for ordinary locales.

A stray pipe does not establish count intent: a target with another number of forms (for example two forms in a three-form locale) stays a form error, and the diagnostic names the locale and both counts. Adding or removing the target plural set changes the input of every locale of that key, so the other locales become stale on the next run. When no target holds a full plural set any more (for example every target is a valid one-form value), the key is no longer a count message: lock count memory is not a signal, so all locales of the key become stale again and are translated as one-form messages. A count used only by application code cannot be inferred when there is no placeholder, plural source or full target set; use structured source forms or `countVariables`. No source-code extraction is performed. To remove old count intent, change source and outputs deliberately and rebuild their accepted state; do not edit internal lock fields as a routine migration.

QA reads the count flag and the expected forms from the runtime group, like the write gate, so it accepts a collapsed count value of a one-form, multi-form or structured source structurally while completeness can remain unresolved. Review corrections may use a supported single `other` wording for every count; category validation still rejects unrelated unknown forms. Wrong partial plural sets remain invalid. `$raw` skips translation but still passes runtime syntax and layout safety.

### Edge whitespace in plural forms

vue-i18n trims the whitespace around the `|` separator, so `"Anhang: | Anhänge: "` renders `"Anhang:"` for the first form. For `vue-i18n` and `nuxt-i18n`, Lexaflow gives every written form the edge spaces of the source form it renders. Those come from each structured member (`$one: "Anhang: "`), from the whole value of a one-form source, or from a pipe source: its outer ends, and a `{' '}` literal written at an inner form edge. Spaces at an inner edge are written as a literal (`"Attachment:{' '} | Attachments: "`); the outer ends of the message stay plain, and a message without edge spaces is written as before. The source-locale output of a one-form source is the source value itself, also for count messages. Literal checks treat `{' '}` and a plain space as equal, so a hand-written target is accepted either way. Where the source form has an edge space and a target writes it as plain spaces next to `|`, vue-i18n trims it; this is reported as a `MESSAGE_EDGE_WHITESPACE` warning in `validate`, `status` and `qa`. The warning names the key, the locale and the form; the `validate` text line prints them as `[en] … (form 0)`. Spaces next to `|` where the source has no edge are not reported. Lexaflow does not rewrite a protected value for this. Inside a pipe source, write an inner edge space as `{' '}` yourself.

lexaflow does not repair existing values with plain edge spaces. A machine-made value with plain edge spaces is not stale: it keeps rendering trimmed and gets the warning. Refresh such keys deliberately and scoped, for example `lexaflow translate --mode incremental --keys 'demo.section.item' --force`. A protected value stays as it is unless you also pass `--human-edits replace` (or `--include-adopted` for an adopted value).

### Decimal plural forms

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
