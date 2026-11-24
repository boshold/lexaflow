import { z } from 'zod'
import { MeaningConflictSchema } from '../types/message-gate.js'
import { QA_CHECKS } from '../types/qa.js'
import { parseGroupId } from '../utils/identity.js'
import { compareCodeUnits } from '../utils/compare.js'

export const GroupHashSchema = z.string().regex(/^[a-f0-9]{64}$/)
export const ReviewChecksSchema = z.array(z.enum(QA_CHECKS)).refine(
  checks => new Set(checks).size === checks.length, 'Duplicate review checks',
).transform(checks => checks.sort(compareCodeUnits))

export const GroupReviewMemorySchema = z.strictObject({
  valueHash: GroupHashSchema,
  policyHash: GroupHashSchema,
  checks: ReviewChecksSchema,
})

export const TargetStateSchema = z.strictObject({
  valueHash: GroupHashSchema,
  inputHash: GroupHashSchema,
  origin: z.enum(['machine', 'human', 'baseline']),
  count: z.literal(true).optional(),
  reviewed: GroupReviewMemorySchema.optional(),
  meaningConflict: MeaningConflictSchema.optional(),
})

function record<Value>(key: z.ZodType<string>, value: z.ZodType<Value>) {
  return z.unknown().transform((input, ctx) => {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      ctx.addIssue({ code: 'custom', message: 'Expected a record' })
      return z.NEVER
    }
    const prototype: unknown = Object.getPrototypeOf(input)
    if (prototype !== Object.prototype && prototype !== null) {
      ctx.addIssue({ code: 'custom', message: 'Expected a plain record' })
      return z.NEVER
    }
    const entries: [string, Value][] = []
    for (const [name, item] of Object.entries(input)) {
      const nameResult = key.safeParse(name)
      const valueResult = value.safeParse(item)
      if (!nameResult.success) for (const issue of nameResult.error.issues) ctx.addIssue({ ...issue, path: [name, ...issue.path] })
      if (!valueResult.success) for (const issue of valueResult.error.issues) ctx.addIssue({ ...issue, path: [name, ...issue.path] })
      if (nameResult.success && valueResult.success) entries.push([nameResult.data, valueResult.data])
    }
    return Object.fromEntries(entries)
  })
}

export const GroupIdSchema = z.string().superRefine((value, ctx) => {
  try { parseGroupId(value) } catch {
    ctx.addIssue({ code: 'custom', message: 'Expected canonical [namespace, typedRuntimeKey] GroupId' })
  }
})

export const LockGroupSchema = z.strictObject({ targets: record(z.string().min(1), TargetStateSchema) })
export const GroupLockSchema = z.strictObject({
  version: z.literal(8),
  revision: z.number().int().nonnegative(),
  groups: record(GroupIdSchema, LockGroupSchema),
})

export type GroupLock = z.infer<typeof GroupLockSchema>
export type LockGroup = z.infer<typeof LockGroupSchema>
export type TargetState = z.infer<typeof TargetStateSchema>
export type GroupReviewMemory = z.infer<typeof GroupReviewMemorySchema>
