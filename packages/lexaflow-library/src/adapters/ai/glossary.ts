import { termFormSpans, wholeTermPattern } from '../../core/term-patterns.js'
import type { TermNoteConfig } from '../../types/config.js'

export function containsWholeTerm(text: string, term: string): boolean {
  if (term.length === 0) return false
  return wholeTermPattern(term).test(text)
}

export function filterGlossary(
  glossary: Record<string, Record<string, string>>,
  locale: string,
  texts: readonly string[],
): Record<string, string> {
  const localeGlossary = glossary[locale] ?? {}
  const entries = Object.entries(localeGlossary)
    .filter(([term]) => texts.some(text => containsWholeTerm(text, term)))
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
 * compound with a note of its own), only that one counts.
 */
export function filterTermNotes(notes: Readonly<Record<string, string | TermNoteConfig>>, sourceLocale: string, texts: readonly string[]): TermNote[] {
  const entries = Object.entries(notes).map(([term, value]) => noteForms(term, value))
  if (entries.length === 0) return []
  const found = new Set<string>()
  for (const text of texts) {
    // `literal`: the letters the form names; on the same word, `Fahrradschloss` wins over `*schloss`
    const spans = entries.flatMap(entry => entry.forms.flatMap(form => termFormSpans(text, form, sourceLocale)
      .map(span => ({ ...span, term: entry.term, literal: form.replaceAll('*', '').length }))))
    for (const span of spans) {
      const length = span.end - span.start
      const covered = spans.some(other => other.term !== span.term && other.start <= span.start && other.end >= span.end
        && (other.end - other.start > length || (other.end - other.start === length && other.literal > span.literal)))
      if (!covered) found.add(span.term)
    }
  }
  return entries
    .filter(entry => found.has(entry.term))
    .sort((left, right) => left.term < right.term ? -1 : left.term > right.term ? 1 : 0)
    .map(({ term, note }) => ({ term, note }))
}
