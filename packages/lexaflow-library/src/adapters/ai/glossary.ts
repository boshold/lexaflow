import { termFormSpans, wholeTermGlobalPattern, wholeTermPattern } from '../../core/term-patterns.js'
import type { TermNoteConfig } from '../../types/config.js'

export function containsWholeTerm(text: string, term: string): boolean {
  if (term.length === 0) return false
  return wholeTermPattern(term).test(text)
}

interface TermSpan {
  term: string
  start: number
  end: number
}

/** Whole, case-insensitive matches of `terms` in `text`, as in {@link containsWholeTerm} */
function termSpans(text: string, terms: readonly string[]): TermSpan[] {
  return terms.flatMap(term => [...text.matchAll(wholeTermGlobalPattern(term))]
    .map(match => ({ term, start: match.index, end: match.index + match[0].length })))
}

/** Whether a span of another term contains `span` and is longer */
function coveredBy(span: TermSpan, spans: readonly TermSpan[]): boolean {
  const length = span.end - span.start
  return spans.some(other => other.term !== span.term && other.start <= span.start && other.end >= span.end && other.end - other.start > length)
}

/**
 * Glossary entries of `locale` that apply in `texts`, sorted by key. A key applies where it occurs as a whole term
 * (case-insensitive) and no longer match of another key covers that occurrence: `key` inside `car key` does not apply
 * when `car key` is a key, but does where it occurs on its own. Keys that differ only in case match the same text and
 * both apply; matches that overlap without one containing the other both apply.
 */
export function filterGlossary(
  glossary: Record<string, Record<string, string>>,
  locale: string,
  texts: readonly string[],
): Record<string, string> {
  const localeGlossary = glossary[locale] ?? {}
  const present = Object.keys(localeGlossary).filter(term => texts.some(text => containsWholeTerm(text, term)))
  const applying = new Set<string>()
  for (const text of texts) {
    const spans = termSpans(text, present)
    for (const span of spans) {
      if (!coveredBy(span, spans)) applying.add(span.term)
    }
  }
  const entries = Object.entries(localeGlossary)
    .filter(([term]) => applying.has(term))
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)

  return Object.fromEntries(entries)
}

export interface TermNote {
  term: string
  note: string
}

interface TermNoteForms extends TermNote {
  forms: string[]
}

function noteForms(term: string, value: string | TermNoteConfig): TermNoteForms {
  return typeof value === 'string' ? { term, note: value, forms: [term] } : { term, note: value.note, forms: [term, ...value.forms ?? []] }
}

/**
 * Notes of the terms that occur in `texts`, by the term or one of its forms, inflected as the source language allows;
 * sorted by term. When a longer match of another term covers a match, or a match of the same text by a longer form (a
 * compound with a note of its own), only that one counts. A longer match of a `glossaryTerms` key covers a note match
 * too, so a compound with its own glossary entry does not send the note of its head.
 */
export function filterTermNotes(
  notes: Readonly<Record<string, string | TermNoteConfig>>,
  sourceLocale: string,
  texts: readonly string[],
  glossaryTerms: readonly string[] = [],
): TermNote[] {
  const entries = Object.entries(notes).map(([term, value]) => noteForms(term, value))
  if (entries.length === 0) return []
  const found = new Set<string>()
  for (const text of texts) {
    // `literal`: the letters the form names; on the same word, `Fahrradschloss` wins over `*schloss`
    const spans = entries.flatMap(entry => entry.forms.flatMap(form => termFormSpans(text, form, sourceLocale)
      .map(span => ({ ...span, term: entry.term, literal: form.replaceAll('*', '').length }))))
    const glossarySpans = termSpans(text, glossaryTerms.filter(term => containsWholeTerm(text, term)))
    for (const span of spans) {
      const length = span.end - span.start
      const covered = spans.some(other => other.term !== span.term && other.start <= span.start && other.end >= span.end
        && (other.end - other.start > length || (other.end - other.start === length && other.literal > span.literal)))
        || glossarySpans.some(other => other.start <= span.start && other.end >= span.end && other.end - other.start > length)
      if (!covered) found.add(span.term)
    }
  }
  return entries
    .filter(entry => found.has(entry.term))
    .sort((left, right) => left.term < right.term ? -1 : left.term > right.term ? 1 : 0)
    .map(({ term, note }) => ({ term, note }))
}
