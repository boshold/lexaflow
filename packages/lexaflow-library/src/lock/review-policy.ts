import { createHash } from 'node:crypto'
import { z } from 'zod'
import { ReviewTermNotesSchema } from '../config/term-notes-schema.js'
import { LocaleQaConfigSchema } from '../config/qa-schema.js'
import { DEFAULT_SEVERITY, DEFAULT_LENGTH_RATIO, DEFAULT_INTERNATIONAL_SHARE, DEFAULT_PLURAL_FORMS_RATIO } from '../core/qa.js'
import { DEFAULT_LEFTOVER_MIN_LENGTH } from '../core/leftover.js'
import { DEFAULT_MIN_OCCURRENCES } from '../core/consistency.js'
import { canonicalJson } from '../utils/identity.js'
import { isPlainRecord } from '../utils/object.js'
import { compareCodeUnits } from '../utils/compare.js'
import { GroupHashSchema, ReviewChecksSchema, TargetStateSchema } from './v8-schema.js'
import type { TargetState } from './v8-schema.js'
import type { QaCheck } from '../types/qa.js'

// Bump when check semantics change, even if their configuration is unchanged.
export const REVIEW_CHECK_REVISION = '6'

export { ReviewTermNotesSchema } from '../config/term-notes-schema.js'

const ReviewPolicySchema = z.object({
  glossary: z.preprocess((input) => {
    if (!isPlainRecord(input)) return undefined
    const prototype: unknown = Object.getPrototypeOf(input)
    return prototype === Object.prototype || prototype === null ? Object.entries(input) : undefined
  }, z.array(z.tuple([z.string(), z.string()]))).transform(entries => Object.fromEntries(entries)).default({}),
  qa: LocaleQaConfigSchema,
  termNotes: ReviewTermNotesSchema,
  customInstructions: z.array(z.string()).default([]),
  formality: z.string().default('prefer_more'),
  reviewMeaning: z.boolean().optional(),
  checkRevision: z.string().min(1).default(REVIEW_CHECK_REVISION),
})

/** Checks added after check revision 6: they count only at a severity other than their default, so existing review memory stays valid */
const LATER_CHECKS: ReadonlySet<string> = new Set<QaCheck>(['quotes', 'invisible', 'uxxxx', 'control', 'entity', 'artefact', 'duplicate', 'truncation'])

function hashedSeverity(configured: Partial<Record<QaCheck, string>> | undefined): Record<string, string> {
  const defaults: Record<string, string> = DEFAULT_SEVERITY
  return Object.fromEntries(Object.entries({ ...DEFAULT_SEVERITY, ...configured })
    .filter(([check, severity]) => !LATER_CHECKS.has(check) || severity !== defaults[check]))
}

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
    ...(policy.reviewMeaning && { reviewMeaning: true }),
    qa: {
      lengthRatio: qa.lengthRatio ?? DEFAULT_LENGTH_RATIO,
      unchangedAllowlist: qa.unchangedAllowlist ?? [],
      leftover: { minLength: qa.leftover?.minLength ?? DEFAULT_LEFTOVER_MIN_LENGTH, ignore: qa.leftover?.ignore ?? [] },
      unchanged: { internationalShare: qa.unchanged?.internationalShare ?? DEFAULT_INTERNATIONAL_SHARE },
      inconsistent: { minOccurrences: qa.inconsistent?.minOccurrences ?? DEFAULT_MIN_OCCURRENCES },
      pluralForms: { minLengthRatio: qa.pluralForms?.minLengthRatio ?? DEFAULT_PLURAL_FORMS_RATIO },
      script: { allow: qa.script?.allow ?? [] },
      alphabet: { allow: qa.alphabet?.allow ?? [] },
      severity: hashedSeverity(qa.severity),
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
