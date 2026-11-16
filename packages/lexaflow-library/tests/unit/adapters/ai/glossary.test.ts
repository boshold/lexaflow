import { describe, expect, it } from 'vitest'
import { filterGlossary, filterTermNotes } from '../../../../src/adapters/ai/glossary.js'
import { TERM_NOTE_CASES } from './term-note-cases.js'

describe('filterGlossary', () => {
  const glossary = {
    de: {
      user: 'Benutzer',
      Dashboard: 'Übersicht',
      Café: 'Kaffeehaus',
      absent: 'nicht vorhanden',
    },
  }

  it('matches case-insensitive whole words and sorts keys', () => {
    expect(filterGlossary(glossary, 'de', ['Open the DASHBOARD for each user.', 'Visit the café']))
      .toEqual({ Café: 'Kaffeehaus', Dashboard: 'Übersicht', user: 'Benutzer' })
  })

  it('does not match fragments or another locale', () => {
    expect(filterGlossary(glossary, 'de', ['A username'])).toEqual({})
    expect(filterGlossary(glossary, 'pl', ['Dashboard'])).toEqual({})
  })
})

describe('filterTermNotes', () => {
  it.each(TERM_NOTE_CASES)('$name ($locale)', ({ locale, notes, texts, sent }) => {
    expect(filterTermNotes(notes, locale, texts).map(note => note.term)).toEqual(sent)
  })

  it('sends the main term and its note once, sorted by term', () => {
    const notes = { Zebra: 'b', apple: { note: 'a', forms: ['apples*', 'pommes'] } }
    expect(filterTermNotes(notes, 'en', ['zebra, applesauce and pommes'])).toEqual([{ term: 'Zebra', note: 'b' }, { term: 'apple', note: 'a' }])
  })
})
