import { describe, expect, it } from 'vitest'
import { invisibleCharacters, stripInvisible } from '../../../src/core/invisible.js'

describe('zero-width characters', () => {
  it('strips zero-width spaces, byte order marks and word joiners the source does not have', () => {
    expect(stripInvisible('Borrowed books', 'Ouvrages\u200B empruntés\uFEFF\u2060')).toBe('Ouvrages empruntés')
    expect(stripInvisible('Borrowed\u200Bbooks', 'Ouvrages\u200Bempruntés')).toBe('Ouvrages\u200Bempruntés')
  })

  it('reports joiners only in Latin, Cyrillic and Greek locales', () => {
    expect(invisibleCharacters('Borrowed books', 'Ouvrages\u200C empruntés', 'fr')).toBe('invisible characters U+200C the source does not have')
    expect(invisibleCharacters('Library', 'Библиотека\u200D', 'ru')).toBe('invisible characters U+200D the source does not have')
    expect(invisibleCharacters('Bookshelves', 'قفسه\u200Cها', 'fa')).toBeUndefined()
    expect(invisibleCharacters('Books', 'क्\u200Dष', 'hi')).toBeUndefined()
    expect(invisibleCharacters('Books', 'كتب\u200B', 'fa')).toBe('invisible characters U+200B the source does not have')
    expect(invisibleCharacters('Borrowed\u200Cbooks', 'Ouvrages\u200Cempruntés', 'fr')).toBeUndefined()
  })
})
