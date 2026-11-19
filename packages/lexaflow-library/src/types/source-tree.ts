import { z } from 'zod'

export const SourcePathSchema = z.array(z.union([z.string(), z.number().int().nonnegative()]))
export type SourcePath = z.infer<typeof SourcePathSchema>

export const SourceMetadataSchema = z.strictObject({
  $context: z.string().optional(),
  $contextOverride: z.string().optional(),
  $example: z.string().optional(),
  $note: z.string().optional(),
  $maxLength: z.number().int().positive().optional(),
  $raw: z.boolean().optional(),
  $countMessage: z.boolean().optional(),
})

export type SourceMetadata = z.infer<typeof SourceMetadataSchema>
export type SourceDirectiveValue = string | number | boolean

function sourceRecord<Value>(schema: z.ZodType<Value>) {
  // Entry tuples preserve __proto__ as a data key.
  return z.preprocess((input) => {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return undefined
    const prototype: unknown = Object.getPrototypeOf(input)
    return prototype === Object.prototype || prototype === null ? Object.entries(input) : undefined
  }, z.array(z.tuple([z.string(), schema]))).transform(entries => Object.fromEntries(entries))
}

export type SourceTree =
  | { kind: 'string'; value: string }
  | { kind: 'array'; items: SourceTree[] }
  | {
    kind: 'object'
    children: Record<string, SourceTree>
    directives: Record<string, SourceDirectiveValue>
  }

export const SourceTreeSchema: z.ZodType<SourceTree> = z.lazy(() => z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('string'), value: z.string() }),
  z.strictObject({ kind: z.literal('array'), items: z.array(SourceTreeSchema) }),
  z.strictObject({
    kind: z.literal('object'),
    children: sourceRecord(SourceTreeSchema),
    directives: sourceRecord(z.union([z.string(), z.number(), z.boolean()])),
  }),
]))

export const SourceEntrySchema = z.strictObject({
  file: z.string(),
  namespace: z.string(),
  key: z.string(),
  baseKey: z.string(),
  sourcePath: SourcePathSchema,
  value: z.string(),
  context: z.string().optional(),
  example: z.string().optional(),
  note: z.string().optional(),
  maxLength: z.number().int().positive().optional(),
  pluralForm: z.enum(['zero', 'one', 'two', 'few', 'many', 'other']).optional(),
  contextVariant: z.enum(['male', 'female', 'neutral']).optional(),
  generated: z.literal(true).optional(),
  isRaw: z.boolean().optional(),
  countMessage: z.boolean().optional(),
})

export type SourceEntry = z.infer<typeof SourceEntrySchema>

export interface SourceCatalog {
  file: string
  namespace: string
  tree: SourceTree
  entries: SourceEntry[]
}
