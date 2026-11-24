import { asSchema, jsonSchema, zodSchema, type FlexibleSchema, type Schema } from 'ai'
import { z } from 'zod'
import { MeaningConflictSchema, UnresolvedMeaningSchema } from '../../types/message-gate.js'
import type { PluralForm } from '../../types/entry.js'
import type { ResponseShape } from './prompt.js'

import { meaningReadingsSchema } from './meaning-reading.js'

const PluralCategorySchema = z.enum(['zero', 'one', 'two', 'few', 'many', 'other'])

/**
 * Plural forms keyed by category, for items with `pipeCategories`. A list, not an object with dynamic keys, and
 * a required field (empty for other items): strict JSON schema allows neither dynamic keys nor optional fields.
 */
const FormsSchema = z.array(z.object({ category: PluralCategorySchema, text: z.string() }))
export type ModelForms = z.infer<typeof FormsSchema>

export const TranslationResponseSchema = z.object({
  items: z.array(z.object({
    id: z.string(),
    text: z.string(),
  })),
})

/** For batches with at least one item with `pipeCategories` */
export const PluralTranslationResponseSchema = z.object({
  items: z.array(z.object({
    id: z.string(),
    text: z.string(),
    forms: FormsSchema,
  })),
})

/** Plural response limited to `categories`; all six categories when undefined */
function limitedForms(categories: readonly PluralForm[] | undefined): typeof FormsSchema {
  const [first, ...rest] = categories ?? []
  if (first === undefined) return FormsSchema
  return z.array(z.object({ category: z.enum([first, ...rest]), text: z.string() }))
}

/**
 * The model gets the limited schema; the answer is checked against `lenient`, so a stray category of one item
 * (a provider that does not enforce the enum) reaches the item's own check instead of failing the whole response
 */
function limited<T>(sent: z.ZodType, lenient: z.ZodType<T>): Schema<T> {
  return jsonSchema<T>(() => zodSchema(sent).jsonSchema, { validate: (value) => {
    const parsed = lenient.safeParse(value)
    return parsed.success ? { success: true, value: parsed.data } : { success: false, error: parsed.error }
  } })
}

/** `categories`: the only categories the forms may use (see `restrictedCategories`) */
export function pluralTranslationSchema(categories?: readonly PluralForm[]): typeof PluralTranslationResponseSchema | Schema<z.infer<typeof PluralTranslationResponseSchema>> {
  if (categories === undefined) return PluralTranslationResponseSchema
  return limited(z.object({ items: z.array(z.object({ id: z.string(), text: z.string(), forms: limitedForms(categories) })) }), PluralTranslationResponseSchema)
}

const checks = z.array(z.object({ id: z.string(), reason: MeaningConflictSchema, example: z.string(), sourceTrue: z.boolean(), translationTrue: z.boolean() }))
const unresolved = z.array(UnresolvedMeaningSchema)
const meaningFields = { checks, unresolved }
const optionalMeaning = { checks: checks.optional(), unresolved: unresolved.optional() }

export const ReviewResponseSchema = z.object({
  confirmedIds: z.array(z.string()),
  corrections: z.array(z.object({
    id: z.string(),
    text: z.string(),
    reason: z.string(),
  })),
})

export const reviewModelSchema = limited(
  z.object({ ...meaningFields, ...ReviewResponseSchema.shape }),
  ReviewResponseSchema.extend(optionalMeaning),
)

/** For review batches with at least one item with `pipeCategories` */
export const PluralReviewResponseSchema = z.object({
  confirmedIds: z.array(z.string()),
  corrections: z.array(z.object({
    id: z.string(),
    text: z.string(),
    forms: FormsSchema,
    reason: z.string(),
  })),
})

export function pluralReviewSchema(categories?: readonly PluralForm[], reviewMeaning = false) {
  const schema = categories === undefined ? PluralReviewResponseSchema : PluralReviewResponseSchema.extend({
    corrections: z.array(z.object({ id: z.string(), text: z.string(), forms: limitedForms(categories), reason: z.string() })),
  })
  if (reviewMeaning) return limited(z.object({ ...meaningFields, ...schema.shape }), PluralReviewResponseSchema.extend(optionalMeaning))
  return categories === undefined ? PluralReviewResponseSchema : limited(schema, PluralReviewResponseSchema)
}

/** Parses the output of either translation schema */
export const TranslationOutputSchema = z.object({
  items: z.array(z.object({ id: z.string(), text: z.string(), forms: FormsSchema.optional() })),
})
export type TranslationOutput = z.infer<typeof TranslationOutputSchema>

/** Parses the output of either review schema */
export const ReviewOutputSchema = z.object({
  ...optionalMeaning,
  confirmedIds: z.array(z.string()),
  corrections: z.array(z.object({ id: z.string(), text: z.string(), forms: FormsSchema.optional(), reason: z.string() })),
})
export type ReviewOutput = z.infer<typeof ReviewOutputSchema>

export interface ReconciledRows<T> {
  accepted: Map<string, T>
  missing: string[]
  refused: Map<string, string>
  unknown: string[]
}

export function reconcileRows<T extends { id: string }>(requested: readonly string[], rows: readonly T[]): ReconciledRows<T> {
  const known = new Set(requested)
  const accepted = new Map<string, T>()
  const refused = new Map<string, string>()
  const unknown = new Set<string>()
  for (const row of rows) {
    if (!known.has(row.id)) { unknown.add(row.id); continue }
    if (accepted.has(row.id) || refused.has(row.id)) {
      accepted.delete(row.id)
      refused.set(row.id, 'duplicate id in model output')
    } else accepted.set(row.id, row)
  }
  const missing = requested.filter(id => !accepted.has(id) && !refused.has(id))
  return { accepted, missing, refused, unknown: [...unknown] }
}

/** A model answer for one item: the text, or the forms for an item with `pipeCategories` */
export interface ModelText {
  text: string
  forms?: ModelForms
}

/** The answer as one string, for logs and for the previous attempt of a retry */
export function attemptText(answer: ModelText): string {
  return answer.forms && answer.forms.length > 0 ? JSON.stringify(answer.forms) : answer.text
}

async function jsonOf<T>(schema: FlexibleSchema<T>): Promise<string> {
  return JSON.stringify(await asSchema(schema).jsonSchema)
}

const schemaJson = new Map<string, Promise<string>>()

/** JSON of the output schema a request of `kind` and `shape` sends, as the API receives it */
export function responseSchemaJson(kind: 'translation' | 'review', shape: ResponseShape, reviewMeaning = false): Promise<string> {
  const key = `${kind}\0${shape.name}\0${reviewMeaning}`
  let json = schemaJson.get(key)
  if (json === undefined) {
    json = shape.name === 'meaning-reading' ? jsonOf(meaningReadingsSchema) : kind === 'review'
      ? shape.plural ? jsonOf(pluralReviewSchema(shape.categories, reviewMeaning)) : jsonOf(reviewMeaning ? reviewModelSchema : ReviewResponseSchema)
      : shape.plural ? jsonOf(pluralTranslationSchema(shape.categories)) : jsonOf(TranslationResponseSchema)
    schemaJson.set(key, json)
  }
  return json
}
