import { z } from 'zod'
import { SourceEntrySchema, SourcePathSchema } from './source-tree.js'

export const RuntimePluralSchema = z.enum(['zero', 'one', 'two', 'few', 'many', 'other'])
export const RuntimeSourceMemberSchema = z.strictObject({
  id: z.string(),
  entry: SourceEntrySchema,
  logicalPath: SourcePathSchema.min(1),
  containers: z.array(z.strictObject({ path: SourcePathSchema, kind: z.enum(['object', 'array']) })),
})
export type RuntimeSourceMember = z.infer<typeof RuntimeSourceMemberSchema>

export const RuntimeGroupMemberSchema = z.strictObject({
  id: z.string(),
  entry: SourceEntrySchema,
  anchorId: z.string().nullable(),
  recipe: z.enum(['source', 'clone-other']),
})
export type RuntimeGroupMember = z.infer<typeof RuntimeGroupMemberSchema>

const InterpolationSchema = z.strictObject({ prefix: z.string(), suffix: z.string() })
export const RuntimeRenderProfileSchema = z.strictObject({
  format: z.enum(['vue-i18n', 'nuxt-i18n', 'i18next']),
  sourceLocale: z.string(),
  targetLocale: z.string(),
  sourceInterpolation: InterpolationSchema,
  interpolation: InterpolationSchema,
  flatKeys: z.boolean(),
  pipePlurals: z.enum(['source', 'cldr']).nullable(),
  pluralDecimals: z.enum(['last', 'cldr']),
  countVariables: z.array(z.string()),
  fillPluralForms: z.boolean(),
  sourceForms: z.number().int().positive(),
  targetForms: z.number().int().positive(),
  sourceFormIndices: z.array(z.number().int().nonnegative()).nullable(),
}).superRefine((profile, ctx) => {
  if (profile.sourceFormIndices === null) return
  if (profile.sourceFormIndices.length !== profile.targetForms) {
    ctx.addIssue({ code: 'custom', path: ['sourceFormIndices'], message: 'Source form mapping must match the target form count' })
  }
  for (const [index, sourceIndex] of profile.sourceFormIndices.entries()) {
    if (sourceIndex >= profile.sourceForms) ctx.addIssue({ code: 'custom', path: ['sourceFormIndices', index], message: 'Source form index is out of range' })
  }
})
export type RuntimeRenderProfile = z.infer<typeof RuntimeRenderProfileSchema>

export const RuntimeGroupSchema = z.strictObject({
  id: z.string(),
  locale: z.string(),
  outputPath: z.string(),
  runtimeKey: SourcePathSchema.min(1),
  memberIds: z.array(z.string()).min(1),
  sourceMembers: z.array(RuntimeSourceMemberSchema).min(1),
  members: z.array(RuntimeGroupMemberSchema).min(1),
  requiredForms: z.array(RuntimePluralSchema),
  countMessage: z.boolean(),
  render: RuntimeRenderProfileSchema,
})
export type RuntimeGroup = z.infer<typeof RuntimeGroupSchema>

export const ObservedRuntimeGroupSchema = RuntimeGroupSchema.extend({
  present: z.boolean(),
  observedValue: z.string().optional(),
  observedHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  valid: z.boolean(),
})
export type ObservedRuntimeGroup = z.infer<typeof ObservedRuntimeGroupSchema>
