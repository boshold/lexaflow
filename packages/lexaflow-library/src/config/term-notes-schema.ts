import { z } from 'zod'
import { AiConfigSchema } from '../adapters/ai/schema.js'

export const ReviewTermNotesSchema = z.preprocess((input) => {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return undefined
  const prototype: unknown = Object.getPrototypeOf(input)
  if (prototype !== Object.prototype && prototype !== null) return undefined
  return Object.entries(input).map(([term, value]) => [term, { [term === '__proto__' ? 'term' : term]: value }])
}, z.array(z.tuple([z.string(), AiConfigSchema.shape.termNotes])))
  // Zod records omit __proto__; validate its value under a safe key, then restore it.
  .transform(entries => {
    const notes = new Map<string, z.output<typeof AiConfigSchema.shape.termNotes>[string]>()
    for (const [term, parsed] of entries) for (const note of Object.values(parsed)) notes.set(term, note)
    return Object.fromEntries(notes)
  })
  .default({})
