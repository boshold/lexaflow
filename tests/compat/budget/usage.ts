import { z } from 'zod'
import type { UsageObservation } from '../../../packages/lexaflow-library/src/adapters/ai/usage.ts'
import { UsdSchema } from './schema.ts'

export function priceObservedUsage(observations: readonly UsageObservation[]): { chargedUsd: number | null; knownChargedUsd: number } {
  const prices = observations.map(observation => z.object({ listPriceUsd: UsdSchema.nullable().optional() }).parse(observation).listPriceUsd)
  const knownChargedUsd = prices.reduce<number>((total, value) => total + (value ?? 0), 0)
  UsdSchema.parse(knownChargedUsd)
  return { chargedUsd: prices.length === 0 || prices.some(value => value === null || value === undefined) ? null : knownChargedUsd, knownChargedUsd }
}

const ObservationsSchema = z.array(z.object({
  inputTokens: z.number().nonnegative().nullable(), outputTokens: z.number().nonnegative().nullable(),
  listPriceUsd: UsdSchema.nullable().optional(),
}))
export function readObservedUsage(error: unknown): readonly UsageObservation[] | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const key = Symbol.for('@bosdev/lexaflow/adapter-usage-observations')
  const portable = ObservationsSchema.safeParse(Object.getOwnPropertyDescriptor(error, key)?.value)
  if (portable.success) return portable.data
  const ordinary = ObservationsSchema.safeParse(Object.getOwnPropertyDescriptor(error, 'observations')?.value)
  return ordinary.success ? ordinary.data : undefined
}
