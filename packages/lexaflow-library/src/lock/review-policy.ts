import { createHash } from 'node:crypto'
import { z } from 'zod'
import { AiConfigSchema } from '../adapters/ai/schema.js'
import { LexaflowConfigSchema } from '../config/schema.js'
import { DEFAULT_SEVERITY, DEFAULT_LENGTH_RATIO, DEFAULT_INTERNATIONAL_SHARE, DEFAULT_PLURAL_FORMS_RATIO } from '../core/qa.js'
import { DEFAULT_LEFTOVER_MIN_LENGTH } from '../core/leftover.js'
import { DEFAULT_MIN_OCCURRENCES } from '../core/consistency.js'
import { canonicalJson } from '../utils/identity.js'
import { compareCodeUnits } from '../utils/compare.js'
import { GroupHashSchema, ReviewChecksSchema, TargetStateSchema } from './v8-schema.js'
import type { TargetState } from './v8-schema.js'
import type { QaCheck } from '../types/qa.js'

// Bump when check semantics change, even if their configuration is unchanged.
export const REVIEW_CHECK_REVISION = '3'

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

const ReviewPolicySchema = z.object({
  glossary: z.preprocess((input) => {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return undefined
    const prototype: unknown = Object.getPrototypeOf(input)
    return prototype === Object.prototype || prototype === null ? Object.entries(input) : undefined
  }, z.array(z.tuple([z.string(), z.string()]))).transform(entries => Object.fromEntries(entries)).default({}),
  qa: LexaflowConfigSchema.shape.qa,
  termNotes: ReviewTermNotesSchema,
  customInstructions: z.array(z.string()).default([]),
  formality: z.string().default('prefer_more'),
  checkRevision: z.string().min(1).default(REVIEW_CHECK_REVISION),
})

/** Input is the resolved policy for one locale; unrelated config fields are excluded. */
export function reviewPolicyHash(input: unknown): string {
  const policy = ReviewPolicySchema.parse(input)
  const qa = policy.qa ?? {}
  return createHash('sha256').update(canonicalJson({
    glossary: policy.glossary,
    termNotes: policy.termNotes,
    customInstructions: policy.customInstructions,
    formality: policy.formality,
    checkRevision: policy.checkRevision,
    qa: {
      lengthRatio: qa.lengthRatio ?? DEFAULT_LENGTH_RATIO,
      unchangedAllowlist: qa.unchangedAllowlist ?? [],
      leftover: { minLength: qa.leftover?.minLength ?? DEFAULT_LEFTOVER_MIN_LENGTH, ignore: qa.leftover?.ignore ?? [] },
      unchanged: { internationalShare: qa.unchanged?.internationalShare ?? DEFAULT_INTERNATIONAL_SHARE },
      inconsistent: { minOccurrences: qa.inconsistent?.minOccurrences ?? DEFAULT_MIN_OCCURRENCES },
      pluralForms: { minLengthRatio: qa.pluralForms?.minLengthRatio ?? DEFAULT_PLURAL_FORMS_RATIO },
      script: { allow: qa.script?.allow ?? [] },
      severity: { ...DEFAULT_SEVERITY, ...qa.severity },
    },
  })).digest('hex')
}

const ReviewContextSchema = z.strictObject({
  valueHash: GroupHashSchema,
  inputHash: GroupHashSchema,
  policyHash: GroupHashSchema,
  structurallyValid: z.boolean(),
})
export type GroupReviewContext = z.infer<typeof ReviewContextSchema>

export function acceptedGroupChecks(target: TargetState | undefined, current: GroupReviewContext): ReadonlySet<QaCheck> {
  const context = ReviewContextSchema.parse(current)
  if (target === undefined) return new Set()
  const state = TargetStateSchema.parse(target)
  const memory = state.reviewed
  if (!context.structurallyValid || state.inputHash !== context.inputHash || state.valueHash !== context.valueHash
    || memory?.valueHash !== context.valueHash || memory.policyHash !== context.policyHash) return new Set()
  return new Set(memory.checks)
}

export function withAcceptedGroupChecks(target: TargetState, current: GroupReviewContext, checks: readonly QaCheck[]): TargetState {
  const state = TargetStateSchema.parse(target)
  const context = ReviewContextSchema.parse(current)
  const selected = ReviewChecksSchema.parse(checks)
  if (!context.structurallyValid || state.inputHash !== context.inputHash || state.valueHash !== context.valueHash) {
    throw new Error('Review acceptance requires structurally valid output matching the recorded value and current input')
  }
  const accepted = [...new Set([...acceptedGroupChecks(state, context), ...selected])].sort(compareCodeUnits)
  if (accepted.length === 0) {
    const { reviewed: _reviewed, ...unreviewed } = state
    return unreviewed
  }
  return { ...state, reviewed: { valueHash: context.valueHash, policyHash: context.policyHash, checks: accepted } }
}
