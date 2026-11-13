import { z } from 'zod'
import { DEFAULT_ECHO_THRESHOLD } from '../../core/echo.js'

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

export const ReasoningLevelSchema = z.enum([
  'provider-default',
  'none',
  'minimal',
  'low',
  'medium',
  'high',
])

export const AI_PROVIDER_NAMES = ['google', 'mistral', 'anthropic', 'openai', 'claude-code', 'codex'] as const

const AiTierSchema = z.enum(['free', 'paid'])
// Deferred keys keep `$VAR` until provider selection resolves them; AiConfigSchema checks the value.
const FileTierSchema = z.union([AiTierSchema, z.templateLiteral(['$', z.string().regex(ENV_NAME)])])
const BatchSizeSchema = z.number().int().min(1).max(100)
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

const CustomInstructionsSchema = z.union([z.array(z.string()), z.record(z.string(), z.array(z.string()))])

export const AiFileConfigSchema = z.object({
  provider: z.enum(AI_PROVIDER_NAMES).optional(),
  providers: AiProvidersSchema.optional(),
  model: z.string().optional(),
  apiKey: z.string().optional(),
  tier: FileTierSchema.optional(),
  reasoning: ReasoningLevelSchema.optional(),
  review: ReviewModeSchema.optional(),
  reviewModel: z.string().optional(),
  reviewReasoning: ReasoningLevelSchema.optional(),
  temperature: z.number().min(0).max(1).optional(),
  formality: FormalitySchema.optional(),
  formalityPerLocale: z.record(z.string(), z.string()).optional(),
  glossary: z.record(z.string(), z.record(z.string(), z.string())).optional(),
  customInstructions: CustomInstructionsSchema.optional(),
  includeKeyContext: z.boolean().optional(),
  batchSize: BatchSizeSchema.optional(),
  echoThreshold: EchoThresholdSchema.optional(),
  adaptiveBatch: z.boolean().optional(),
  rateLimit: RateLimitSchema.optional(),
})

export const AiConfigSchema = z.object({
  provider: z.enum(AI_PROVIDER_NAMES),
  model: z.string().optional(),
  apiKey: z.string().min(1).optional(),
  tier: AiTierSchema.optional(),
  reasoning: ReasoningLevelSchema.default('none'),
  review: ReviewModeSchema.default(true),
  reviewModel: z.string().optional(),
  reviewReasoning: ReasoningLevelSchema.default('low'),
  temperature: z.number().min(0).max(1).default(0.2),
  formality: FormalitySchema.default('prefer_more'),
  formalityPerLocale: z.record(z.string(), z.string()).default({}),
  glossary: z.record(z.string(), z.record(z.string(), z.string())).default({}),
  customInstructions: CustomInstructionsSchema.default([]),
  includeKeyContext: z.boolean().default(true),
  batchSize: BatchSizeSchema.default(40),
  echoThreshold: EchoThresholdSchema.default(DEFAULT_ECHO_THRESHOLD),
  adaptiveBatch: z.boolean().default(true),
  rateLimit: RateLimitSchema.optional(),
})
