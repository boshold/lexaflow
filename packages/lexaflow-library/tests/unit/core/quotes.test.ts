import { describe, expect, it } from 'vitest'
import { strayQuote } from '../../../src/core/quotes.js'

describe('strayQuote', () => {
  it.each([
    ['Borrowed books', 'Ouvrages empruntés"', 'ends with ", which the source does not; the quotes are unpaired'],
    ['Press "Bookshelf"', 'Drücken Sie auf „Bücherregal“"', '3 double quote(s) where the source has 2; the quotes are unpaired'],
    ['Shelf', 'Regal“', 'ends with “, which the source does not; the quotes are unpaired'],
  ])('flags %j → %j', (source, target, message) => {
    expect(strayQuote(source, target)).toBe(message)
  })

  it.each([
    ['Press "Bookshelf"', 'Drücken Sie auf „Bücherregal“'],
    ['Borrowed "books"', 'Ouvrages « empruntés »'],
    ['The "Bookshelf" button', 'Die Schaltfläche „Bücherregal“'],
    ['Press "Bookshelf"', 'Drücken Sie auf Bücherregal'],
    ['A 12" shelf', 'Ein 12" Regal'],
    ['Library rules', 'כללי הספרייה של צה"ל'],
    ['Borrowed books', 'Ouvrages empruntés'],
  ])('accepts %j → %j', (source, target) => {
    expect(strayQuote(source, target)).toBeUndefined()
  })
})
