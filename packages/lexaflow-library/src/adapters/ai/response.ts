import { z } from 'zod'

export const TranslationResponseSchema = z.object({
  items: z.array(z.object({
    id: z.string(),
    text: z.string(),
  })),
})

export const ReviewResponseSchema = z.object({
  corrections: z.array(z.object({
    id: z.string(),
    text: z.string(),
    reason: z.string(),
  })),
})
