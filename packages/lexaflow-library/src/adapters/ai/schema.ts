import { z } from 'zod'

export const ReasoningLevelSchema = z.enum([
  'provider-default',
  'none',
  'minimal',
  'low',
  'medium',
  'high',
])

export const AiConfigSchema = z.object({
  provider: z.enum(['google', 'mistral']),
  model: z.string().optional(),
  apiKey: z.string().min(1),
  tier: z.enum(['free', 'paid']).default('free'),
  reasoning: ReasoningLevelSchema.default('none'),
  review: z.boolean().default(true),
  reviewModel: z.string().optional(),
  reviewReasoning: ReasoningLevelSchema.default('low'),
  temperature: z.number().min(0).max(1).default(0.2),
  formality: z.enum(['default', 'more', 'less', 'prefer_more', 'prefer_less']).default('prefer_more'),
  formalityPerLocale: z.record(z.string(), z.string()).default({}),
  glossary: z.record(z.string(), z.record(z.string(), z.string())).default({}),
  customInstructions: z.array(z.string()).default([]),
  includeKeyContext: z.boolean().default(true),
  batchSize: z.number().int().min(1).max(100).default(40),
  rateLimit: z.object({
    rpm: z.number().int().positive().optional(),
    tpm: z.number().int().positive().optional(),
    rpd: z.number().int().positive().optional(),
  }).optional(),
})
