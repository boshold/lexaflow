import { describe, expect, it } from 'vitest'
import { isCountLabel } from '../../../src/core/count-labels.js'
import { tokenize } from '../../../src/core/tokenizer.js'

const label = (value: string, countVariables = ['count', 'n']) =>
  isCountLabel(tokenize(value, { prefix: '{', suffix: '}' }, { protectVueI18nSyntax: true }).tokenized, countVariables)

describe('isCountLabel', () => {
  it.each([
    'Loans ({count})',
    'Loans ({count}):',
    'Loans: {count}',
    'Loans:{count}  ',
    'Pages ({n})',
    'Results ({count}/{total})',
    'Results ({count} / {total})',
    'Late returns ({count}) ',
    'Note @:common.title: {count}',
    'Loans ({count}).',
    'Loans: {count}.',
    'Shelf \uE000 ({count})',
  ])('keeps "%s" one form', (value) => {
    expect(label(value)).toBe(true)
  })

  it.each([
    '{count} items',
    'Cart ({count} items)',
    'Shown in {count} recipes',
    'Loans ({count}) for {name}',
    '{count} loans: {total}',
    'Borrowed ({count}) books',
    'Status: {count} overdue',
    'Total: {total}',
    'Shelf {n}',
    'Loans',
    'Loans ({count})!',
    'Loans ({count}) today.',
  ])('keeps "%s" a count message or not a label', (value) => {
    expect(label(value)).toBe(false)
  })

  it('looks only at the configured count variables', () => {
    expect(label('Loans ({total})')).toBe(false)
    expect(label('Loans ({total})', ['total'])).toBe(true)
    expect(label('{count} of {total} ({total})', ['count'])).toBe(false)
  })
})
