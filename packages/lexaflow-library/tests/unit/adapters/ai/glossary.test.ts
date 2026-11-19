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

describe('filterGlossary: longest key wins', () => {
  const glossary = {
    es: {
      key: 'clave',
      'car key': 'llave del coche',
      light: 'luz',
      'traffic light': 'semáforo',
      'light pole': 'farola',
      pole: 'poste',
      Light: 'Luz',
    },
  }

  it('drops a shorter key inside a longer key', () => {
    expect(filterGlossary(glossary, 'es', ['Lost car key'])).toEqual({ 'car key': 'llave del coche' })
    expect(filterGlossary(glossary, 'es', ['The traffic light is red'])).toEqual({ 'traffic light': 'semáforo' })
  })

  it('keeps the shorter key where it also occurs on its own', () => {
    expect(filterGlossary(glossary, 'es', ['Car key or key card'])).toEqual({ 'car key': 'llave del coche', key: 'clave' })
    expect(filterGlossary(glossary, 'es', ['Traffic light', 'Turn on the light']))
      .toEqual({ Light: 'Luz', light: 'luz', 'traffic light': 'semáforo' })
  })

  it('keeps both matches that overlap without one containing the other', () => {
    expect(filterGlossary({ es: { 'traffic light': 'semáforo', 'light pole': 'farola' } }, 'es', ['Traffic light pole']))
      .toEqual({ 'light pole': 'farola', 'traffic light': 'semáforo' })
  })

  it('drops a key covered by a longer key that overlaps a third key (chain)', () => {
    expect(filterGlossary(glossary, 'es', ['Traffic light pole'])).toEqual({ 'light pole': 'farola', 'traffic light': 'semáforo' })
  })

  it('keeps keys of the same span at the same start', () => {
    expect(filterGlossary(glossary, 'es', ['LIGHT'])).toEqual({ Light: 'Luz', light: 'luz' })
  })
})

describe('filterTermNotes', () => {
  it('drops the note of a term inside a longer glossary key, and keeps it where the term occurs on its own', () => {
    const notes = { light: 'Lamp, not weight' }
    expect(filterTermNotes(notes, 'en', ['Traffic light'], ['traffic light'])).toEqual([])
    expect(filterTermNotes(notes, 'en', ['Traffic light', 'Turn on the lights'], ['traffic light'])).toEqual([{ term: 'light', note: 'Lamp, not weight' }])
    expect(filterTermNotes(notes, 'en', ['Traffic light'], ['light'])).toEqual([{ term: 'light', note: 'Lamp, not weight' }])
  })

  it.each(TERM_NOTE_CASES)('$name ($locale)', ({ locale, notes, texts, sent }) => {
    expect(filterTermNotes(notes, locale, texts).map(note => note.term)).toEqual(sent)
  })

  it('sends the main term and its note once, sorted by term', () => {
    const notes = { Zebra: 'b', apple: { note: 'a', forms: ['apples*', 'pommes'] } }
    expect(filterTermNotes(notes, 'en', ['zebra, applesauce and pommes'])).toEqual([{ term: 'Zebra', note: 'b' }, { term: 'apple', note: 'a' }])
  })
})
