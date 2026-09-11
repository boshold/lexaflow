import { describe, expect, it } from 'vitest'
import { filterGlossary } from '../../../../src/adapters/ai/glossary.js'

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
