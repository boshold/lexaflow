import { describe, expect, it } from 'vitest'
import { ReviewResponseSchema, TranslationResponseSchema } from '../../../../src/adapters/ai/response.js'

describe('AI response schemas', () => {
  it('accepts translation items', () => {
    expect(TranslationResponseSchema.parse({ items: [{ id: '1', text: 'Hallo' }] }))
      .toEqual({ items: [{ id: '1', text: 'Hallo' }] })
  })

  it('accepts review corrections', () => {
    expect(ReviewResponseSchema.parse({ confirmedIds: [], corrections: [{ id: '1', text: 'Hallo', reason: 'More natural' }] }))
      .toEqual({ confirmedIds: [], corrections: [{ id: '1', text: 'Hallo', reason: 'More natural' }] })
  })

  it('rejects incomplete response items', () => {
    expect(TranslationResponseSchema.safeParse({ items: [{ id: '1' }] }).success).toBe(false)
    expect(ReviewResponseSchema.safeParse({ corrections: [{ id: '1', text: 'Hallo' }] }).success).toBe(false)
  })
})
