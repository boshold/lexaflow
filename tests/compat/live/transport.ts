import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { BudgetStore } from '../budget/ledger.ts'
import { invokeWithBudget } from '../budget/reservations.ts'
import { type InvocationPlan } from '../live-policy.ts'

export const liveModels = Object.freeze({ generator: 'claude-haiku-5-5', judge: 'claude-opus-5-5' })
export const UsageSchema = z.object({ input_tokens: z.number().int().nonnegative(), output_tokens: z.number().int().nonnegative(), inference_geo: z.enum(['global', 'us', 'not_available']).nullable(), speed: z.enum(['standard', 'fast']).nullable(), service_tier: z.enum(['standard', 'priority', 'batch']).nullable(), cache_creation_input_tokens: z.number().int().nonnegative().optional(), cache_read_input_tokens: z.number().int().nonnegative().optional(), cache_creation: z.object({ ephemeral_5m_input_tokens: z.number().int().nonnegative(), ephemeral_1h_input_tokens: z.number().int().nonnegative() }).optional() })
export type ApiUsage = z.infer<typeof UsageSchema>
export interface HttpAttempt { kind: 'generation' | 'preflight'; invocationId: string; cellId: string; model: string; status: number | null; usage: ApiUsage | null; chargedUsd: number | null; requestHash?: string }
export const pricingVersion = 'anthropic-official-2026-11-17-standard-global'
export const standardBillingMode = Object.freeze({ inference_geo: 'global', speed: 'standard', service_tier: 'standard_only' })
const StandardRequestPricingSchema = z.object({ inference_geo: z.literal('global').optional(), speed: z.literal('standard').optional(), service_tier: z.literal('standard_only').optional() })
export function requireStandardRequestPricing(input: unknown): typeof standardBillingMode {
  if (!StandardRequestPricingSchema.safeParse(input).success) throw new Error('LIVE_REQUEST_PRICING_UNSUPPORTED')
  return standardBillingMode
}
export class UnsupportedUsagePricingError extends Error {
  readonly usage: ApiUsage
  constructor(usage: ApiUsage) {
    super('LIVE_RESPONSE_PRICING_UNSUPPORTED')
    this.name = 'UnsupportedUsagePricingError'
    this.usage = usage
  }
}
export function pricing(model: string) {
  if (model === liveModels.generator) return { version: pricingVersion, inputUsdPerMillion: 0.1, outputUsdPerMillion: 0.5 }
  if (model === liveModels.judge) return { version: pricingVersion, inputUsdPerMillion: 4, outputUsdPerMillion: 20 }
  throw new Error('LIVE_PRICING_UNKNOWN')
}
export function charge(model: string, usage: ApiUsage): number {
  const price = pricing(model)
  if (usage.inference_geo !== 'global' || usage.speed !== 'standard' || usage.service_tier !== 'standard') throw new UnsupportedUsagePricingError(usage)
  const write = usage.cache_creation_input_tokens ?? 0
  const read = usage.cache_read_input_tokens ?? 0
  const detailedWrite = (usage.cache_creation?.ephemeral_5m_input_tokens ?? 0) + (usage.cache_creation?.ephemeral_1h_input_tokens ?? 0)
  if (write !== 0 || read !== 0 || detailedWrite !== 0) throw new Error('LIVE_UNEXPECTED_CACHE_USAGE')
  return Math.ceil((usage.input_tokens * price.inputUsdPerMillion + usage.output_tokens * price.outputUsdPerMillion) * 1000) / 1_000_000_000
}
const RequestSchema = z.object({ model: z.string(), max_tokens: z.number().int().positive().optional(), stream: z.boolean().optional() }).passthrough()
function hasCacheControl(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasCacheControl)
  if (value === null || typeof value !== 'object') return false
  return Object.entries(value).some(([key, child]) => key === 'cache_control' || hasCacheControl(child))
}
export interface HttpContext { store: BudgetStore; runId: string; cellId: string; tool: 'lexaflow' | 'fixture'; model: string; attempts: HttpAttempt[] }
export async function withBudgetedAnthropic<T>(context: HttpContext, operation: () => Promise<T>, fetcher: typeof fetch = globalThis.fetch): Promise<T> {
  const previous = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const cell = await context.store.readCell(context.cellId)
    if (cell.tool !== context.tool || cell.provider !== 'anthropic' || cell.model !== context.model) throw new Error('LIVE_HTTP_CELL_MISMATCH')
    const original = new Request(input, init)
    const url = new URL(original.url)
    if (url.origin === 'https://api.anthropic.com' && url.pathname === `/v1/models/${encodeURIComponent(context.model)}` && url.search === '' && original.method === 'GET') {
      const invocationId = `preflight-${randomUUID()}`
      const attempt: HttpAttempt = { kind: 'preflight', invocationId, cellId: context.cellId, model: context.model, status: null, usage: null, chargedUsd: null }
      return invokeWithBudget(context.store, { invocationId, runId: context.runId, cellId: context.cellId, tool: context.tool, purpose: 'generation', provider: 'anthropic', model: context.model, billing: 'free', liveCallsAllowed: true, sdkRetries: 0, outputBoundSupported: false, pricing: null }, async control => {
        context.attempts.push(attempt)
        const response = await fetcher(original, { signal: AbortSignal.any([original.signal, control.signal]), redirect: 'error' })
        attempt.status = response.status
        attempt.chargedUsd = 0
        return { value: response, chargedUsd: 0, knownChargedUsd: 0 }
      })
    }
    if (url.origin !== 'https://api.anthropic.com' || url.pathname !== '/v1/messages' || original.method !== 'POST') throw new Error('LIVE_ENDPOINT_DENIED')
    const text = await original.text()
    if (Buffer.byteLength(text) > 90_000) throw new Error('LIVE_INPUT_BOUND_EXCEEDED')
    const body = RequestSchema.parse(JSON.parse(text))
    if (body.model !== context.model || body.stream === true || hasCacheControl(body)) throw new Error('LIVE_REQUEST_UNSUPPORTED')
    const billingMode = requireStandardRequestPricing(body)
    const maxOutputTokens = Math.min(body.max_tokens ?? 8192, 8192)
    const maxInputTokens = Buffer.byteLength(text) + 4096
    const invocationId = `http-${randomUUID()}`
    const attempt: HttpAttempt = { kind: 'generation', invocationId, cellId: context.cellId, model: body.model, status: null, usage: null, chargedUsd: null }
    const plan: InvocationPlan = { invocationId, runId: context.runId, cellId: context.cellId, tool: context.tool, purpose: 'generation', provider: 'anthropic', model: body.model, billing: 'paid', liveCallsAllowed: true, sdkRetries: 0, maxInputTokens, maxOutputTokens, outputBoundSupported: true, pricing: pricing(body.model) }
    return invokeWithBudget(context.store, plan, async control => {
      context.attempts.push(attempt)
      const response = await fetcher(original.url, { method: 'POST', headers: original.headers, body: JSON.stringify({ ...body, ...billingMode, speed: body.model === liveModels.generator ? undefined : billingMode.speed, max_tokens: maxOutputTokens }), signal: AbortSignal.any([original.signal, control.signal]), redirect: 'error' })
      attempt.status = response.status
      if (!response.ok) {
        const knownZero = [400, 401, 403, 404, 413, 429].includes(response.status)
        attempt.chargedUsd = knownZero ? 0 : null
        return { value: response, chargedUsd: attempt.chargedUsd, knownChargedUsd: 0 }
      }
      const payload = z.object({ usage: UsageSchema }).parse(await response.clone().json())
      if (payload.usage.input_tokens > maxInputTokens || payload.usage.output_tokens > maxOutputTokens) throw new Error('LIVE_PROVIDER_BOUND_EXCEEDED')
      attempt.usage = payload.usage
      attempt.chargedUsd = charge(body.model, payload.usage)
      return { value: response, chargedUsd: attempt.chargedUsd, knownChargedUsd: attempt.chargedUsd }
    })
  }
  try { return await operation() } finally { globalThis.fetch = previous }
}
