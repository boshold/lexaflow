import { z } from 'zod'
import { BudgetError } from './budget/ledger.ts'
import { IdentifierSchema, UsdSchema } from './budget/schema.ts'

export const PricingSchema = z.object({
  version: IdentifierSchema,
  inputUsdPerMillion: UsdSchema,
  outputUsdPerMillion: UsdSchema,
}).strict()
export const InvocationPlanSchema = z.object({
  invocationId: IdentifierSchema, runId: IdentifierSchema, cellId: IdentifierSchema,
  tool: z.enum(['lexaflow', 'fixture']), purpose: z.enum(['generation', 'review', 'repair', 'judge']),
  provider: IdentifierSchema, model: IdentifierSchema, billing: z.enum(['free', 'paid', 'subscription']),
  liveCallsAllowed: z.boolean(), sdkRetries: z.number().int().nonnegative(),
  maxInputTokens: z.number().int().positive().max(10_000_000).optional(),
  maxOutputTokens: z.number().int().positive().max(1_000_000).optional(),
  outputBoundSupported: z.boolean(), pricing: PricingSchema.nullable(),
}).strict()
export type InvocationPlan = z.infer<typeof InvocationPlanSchema>
export function reservationFor(input: InvocationPlan): { reservedUsd: number; pricingVersion: string | null } {
  const plan = InvocationPlanSchema.parse(input)
  if (!plan.liveCallsAllowed) throw new BudgetError('LIVE_VALIDATION_DENIED')
  if (plan.sdkRetries !== 0) throw new BudgetError('LIVE_SDK_RETRIES_UNACCOUNTED')
  if (plan.maxOutputTokens !== undefined && !plan.outputBoundSupported) throw new BudgetError('LIVE_OUTPUT_BOUND_UNSUPPORTED')
  if (plan.billing !== 'paid') return { reservedUsd: 0, pricingVersion: null }
  if (plan.pricing === null) throw new BudgetError('LIVE_PRICING_UNKNOWN')
  if (plan.maxInputTokens === undefined || plan.maxOutputTokens === undefined || !plan.outputBoundSupported) throw new BudgetError('LIVE_RESERVATION_UNBOUNDED')
  const reservedUsd = Math.ceil(((plan.maxInputTokens * plan.pricing.inputUsdPerMillion + plan.maxOutputTokens * plan.pricing.outputUsdPerMillion) / 1_000_000) * 1_000_000_000) / 1_000_000_000
  if (!Number.isFinite(reservedUsd) || reservedUsd <= 0) throw new BudgetError('LIVE_RESERVATION_INVALID')
  return { reservedUsd: UsdSchema.parse(reservedUsd), pricingVersion: plan.pricing.version }
}
export function requireLiveOptIn(environment: NodeJS.ProcessEnv): void {
  if (environment.LEXAFLOW_LIVE_VALIDATION !== 'approve-shared-20-usd') throw new BudgetError('LIVE_VALIDATION_DENIED')
}
