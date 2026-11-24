import { z } from 'zod'
import { AI_PROVIDER_NAMES } from '../../option-values.js'
import { DEFAULT_ECHO_THRESHOLD } from '../../core/echo.js'

export { AI_PROVIDER_NAMES }

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

export const ReasoningLevelSchema = z.enum([
  'provider-default',
  'none',
  'minimal',
  'low',
  'medium',
  'high',
])

const AiTierSchema = z.enum(['free', 'paid'])
// Deferred keys keep `$VAR` until provider selection resolves them; AiConfigSchema checks the value.
const FileTierSchema = z.union([AiTierSchema, z.templateLiteral(['$', z.string().regex(ENV_NAME)])])
const BatchSizeSchema = z.number().int().min(1).max(100)
/** Per AI request; unset: 120 s for translation and 300 s for review requests */
const RequestTimeoutSchema = z.number().int().min(1_000).max(3_600_000)
/** Share of unchanged source words that rejects a translation as an echo; 1 disables near echoes */
const EchoThresholdSchema = z.number().min(0).max(1)
const RateLimitSchema = z.object({
  rpm: z.number().int().positive().optional(),
  tpm: z.number().int().positive().optional(),
  rpd: z.number().int().positive().optional(),
})
/** `true` reviews every batch, `'flagged'` only items that the qa warning checks flag */
const ReviewModeSchema = z.union([z.boolean(), z.literal('flagged')])
const FormalitySchema = z.enum(['default', 'more', 'less', 'prefer_more', 'prefer_less'])

export const AiProviderSettingsSchema = z.object({
  model: z.string().optional(),
  reviewModel: z.string().optional(),
  apiKey: z.string().optional(),
  tier: FileTierSchema.optional(),
  reasoning: ReasoningLevelSchema.optional(),
  reviewReasoning: ReasoningLevelSchema.optional(),
  rateLimit: RateLimitSchema.optional(),
  batchSize: BatchSizeSchema.optional(),
})

const providerNameList = AI_PROVIDER_NAMES.join(', ')

const AiProvidersSchema = z.strictObject(
  {
    'google': AiProviderSettingsSchema.optional(),
    'mistral': AiProviderSettingsSchema.optional(),
    'anthropic': AiProviderSettingsSchema.optional(),
    'openai': AiProviderSettingsSchema.optional(),
    'claude-code': AiProviderSettingsSchema.optional(),
    'codex': AiProviderSettingsSchema.optional(),
  },
  {
    error: issue => issue.code === 'unrecognized_keys'
      ? `Unknown provider ${issue.keys.map(key => `"${key}"`).join(', ')}. Valid providers: ${providerNameList}`
      : undefined,
  },
)

export const TERM_NOTE_MAX_LENGTH = 200

export const TERM_NOTE_MAX_FORMS = 20

const TermNoteTextSchema = z.string().trim().min(1, 'note must not be empty').max(TERM_NOTE_MAX_LENGTH, `note must have at most ${TERM_NOTE_MAX_LENGTH} characters`)

/** Further source form: plain (inflected like the term), `*head` (end of a longer word) or `start*` (start of a word) */
const TermFormSchema = z.string().trim().min(1, 'form must not be empty').superRefine((form, ctx) => {
  if (form.length === 0) return
  const inner = form.replace(/^\*/, '').replace(/\*$/, '')
  if (inner.length === 0 || inner.includes('*') || (form.startsWith('*') && form.endsWith('*'))) {
    ctx.addIssue({ code: 'custom', message: 'form may have one * only, at its start or its end' })
  }
  else if (form.includes('*') && /\s/.test(form)) {
    ctx.addIssue({ code: 'custom', message: 'form with * must be one word' })
  }
})

/** Source term to a note on its meaning in this product, optionally with further forms that get the same note */
const TermNotesSchema = z.record(
  z.string(),
  // A plain note is a note without forms; one object schema keeps the error messages precise
  z.preprocess(value => typeof value === 'string' ? { note: value } : value, z.strictObject({
    note: TermNoteTextSchema,
    forms: z.array(TermFormSchema).max(TERM_NOTE_MAX_FORMS, `at most ${TERM_NOTE_MAX_FORMS} forms per term`).optional(),
  })),
).superRefine((notes, ctx) => {
  for (const term of Object.keys(notes)) {
    if (term.trim().length === 0) ctx.addIssue({ code: 'custom', path: [term], message: 'term (the key of an ai.termNotes entry) must not be empty' })
  }
})

const CustomInstructionsSchema = z.union([z.array(z.string()), z.record(z.string(), z.array(z.string()))])

export const AiFileConfigSchema = z.object({
  provider: z.enum(AI_PROVIDER_NAMES).optional(),
  providers: AiProvidersSchema.optional(),
  model: z.string().optional(),
  apiKey: z.string().optional(),
  tier: FileTierSchema.optional(),
  reasoning: ReasoningLevelSchema.optional(),
  review: ReviewModeSchema.optional(),
  reviewMeaning: z.boolean().optional(),
  reviewModel: z.string().optional(),
  reviewReasoning: ReasoningLevelSchema.optional(),
  temperature: z.number().min(0).max(1).optional(),
  formality: FormalitySchema.optional(),
  formalityPerLocale: z.record(z.string(), z.string()).optional(),
  glossary: z.record(z.string(), z.record(z.string(), z.string())).optional(),
  termNotes: TermNotesSchema.optional(),
  customInstructions: CustomInstructionsSchema.optional(),
  includeKeyContext: z.boolean().optional(),
  batchSize: BatchSizeSchema.optional(),
  echoThreshold: EchoThresholdSchema.optional(),
  adaptiveBatch: z.boolean().optional(),
  promptCache: z.boolean().optional(),
  reviewFlaggedShare: z.number().min(0).max(1).optional(),
  batch: z.boolean().optional(),
  rateLimit: RateLimitSchema.optional(),
  requestTimeoutMs: RequestTimeoutSchema.optional(),
  calibration: z.boolean().optional(),
})

export const AiConfigSchema = z.object({
  provider: z.enum(AI_PROVIDER_NAMES),
  model: z.string().optional(),
  apiKey: z.string().min(1).optional(),
  tier: AiTierSchema.optional(),
  reasoning: ReasoningLevelSchema.default('none'),
  review: ReviewModeSchema.default(true),
  reviewMeaning: z.boolean().optional(),
  reviewModel: z.string().optional(),
  reviewReasoning: ReasoningLevelSchema.default('low'),
  temperature: z.number().min(0).max(1).default(0.2),
  formality: FormalitySchema.default('prefer_more'),
  formalityPerLocale: z.record(z.string(), z.string()).default({}),
  glossary: z.record(z.string(), z.record(z.string(), z.string())).default({}),
  termNotes: TermNotesSchema.default({}),
  customInstructions: CustomInstructionsSchema.default([]),
  includeKeyContext: z.boolean().default(true),
  batchSize: BatchSizeSchema.default(40),
  echoThreshold: EchoThresholdSchema.default(DEFAULT_ECHO_THRESHOLD),
  adaptiveBatch: z.boolean().default(true),
  promptCache: z.boolean().default(true),
  reviewFlaggedShare: z.number().min(0).max(1).optional(),
  batch: z.boolean().optional(),
  rateLimit: RateLimitSchema.optional(),
  requestTimeoutMs: RequestTimeoutSchema.optional(),
  calibration: z.boolean().optional(),
})
