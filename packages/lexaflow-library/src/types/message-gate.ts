import { z } from 'zod'
import { QaConfigSchema } from '../config/qa-schema.js'
import { SourcePathSchema } from './source-tree.js'

export const MeaningConflictSchema = z.enum(['deadline', 'negation', 'permission', 'obligation', 'exception', 'numeric-boundary'])
export const UnresolvedMeaningSchema = z.object({ id: z.string(), reason: MeaningConflictSchema })
export type MeaningConflict = z.infer<typeof MeaningConflictSchema>

export const MessageDiagnosticSchema = z.strictObject({
  code: z.string(),
  message: z.string(),
  severity: z.enum(['error', 'warning', 'info']),
  id: z.string().optional(),
  locale: z.string().optional(),
  key: z.string().optional(),
  form: z.number().int().nonnegative().optional(),
})
export type MessageDiagnostic = z.infer<typeof MessageDiagnosticSchema>

export const MessagePolicySchema = z.strictObject({
  producer: z.enum(['translation', 'review', 'adopt', 'import', 'raw', 'source', 'existing', 'review-confirmation']).default('translation'),
  qa: QaConfigSchema,
  htmlMessages: z.enum(['reject', 'allow']).optional(),
  linkSnapshot: z.strictObject({
    locale: z.string(),
    fallbackLocales: z.array(z.string()).default([]).transform(locales => [...new Set(locales)]),
    ownedKeys: z.array(SourcePathSchema),
    edges: z.array(z.strictObject({ from: z.string(), to: z.string(), token: z.string() })).default([]),
  }).optional(),
})
export type MessagePolicy = z.input<typeof MessagePolicySchema>

export const CandidateGateResultSchema = z.discriminatedUnion('accepted', [
  z.strictObject({ accepted: z.literal(true), value: z.string(), diagnostics: z.array(MessageDiagnosticSchema) }),
  z.strictObject({ accepted: z.literal(false), diagnostics: z.array(MessageDiagnosticSchema) }),
])
export type CandidateGateResult = z.infer<typeof CandidateGateResultSchema>
