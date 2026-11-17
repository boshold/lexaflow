import { z } from 'zod'
import { readObservedUsage, priceObservedUsage } from './usage.ts'
import { BudgetStore, BudgetError } from './ledger.ts'
import { BudgetEntrySchema, IdentifierSchema, UsdSchema, committedUnits, usdUnits, type BudgetEntry, type SharedBudgetLedger } from './schema.ts'
import { reservationFor, type InvocationPlan } from '../live-policy.ts'

export async function reserveInvocation(store: BudgetStore, plan: InvocationPlan, now = Date.now()): Promise<BudgetEntry> {
  z.number().int().nonnegative().parse(now)
  const pricing = reservationFor(plan)
  let reserved: BudgetEntry | undefined
  await store.update(async (ledger, readCell) => {
    if (ledger.entries.some(entry => entry.invocationId === plan.invocationId)) throw new BudgetError('BUDGET_INVOCATION_EXISTS')
    const cell = await readCell(plan.cellId)
    if (cell.tool !== plan.tool) throw new BudgetError('BUDGET_CELL_IDENTITY_MISMATCH')
    if (now < cell.startedAt || now >= cell.deadlineAt) throw new BudgetError('BUDGET_CELL_EXPIRED')
    if (ledger.entries.filter(entry => entry.cellId === plan.cellId).length >= cell.maxRequests) throw new BudgetError('BUDGET_CELL_REQUEST_LIMIT')
    if (plan.billing === 'paid') {
      if (ledger.entries.some(entry => entry.billing === 'paid' && entry.state === 'unknown')) throw new BudgetError('BUDGET_UNKNOWN_CHARGES')
      if (committedUnits(ledger) + usdUnits(pricing.reservedUsd) > usdUnits(ledger.admissionUsd)) throw new BudgetError('BUDGET_ADMISSION_EXHAUSTED')
    }
    reserved = BudgetEntrySchema.parse({ invocationId: plan.invocationId, runId: plan.runId, cellId: plan.cellId, tool: plan.tool, purpose: plan.purpose, provider: plan.provider, model: plan.model, billing: plan.billing, ...pricing, knownChargedUsd: 0, chargedUsd: null, state: 'reserved' })
    ledger.entries.push(reserved)
  })
  if (reserved === undefined) throw new BudgetError('BUDGET_RESERVATION_MISSING')
  return reserved
}
const ChargeSchema = z.object({ invocationId: IdentifierSchema, chargedUsd: UsdSchema }).strict()
export async function settleInvocation(store: BudgetStore, invocationId: string, chargedUsd: number): Promise<SharedBudgetLedger> {
  const input = ChargeSchema.parse({ invocationId, chargedUsd })
  return store.update(async ledger => {
    const entry = ledger.entries.find(row => row.invocationId === input.invocationId)
    if (entry === undefined) throw new BudgetError('BUDGET_INVOCATION_MISSING')
    if (entry.state === 'settled') {
      if (entry.chargedUsd !== input.chargedUsd) throw new BudgetError('BUDGET_SETTLEMENT_CONFLICT')
      return
    }
    if (input.chargedUsd < entry.knownChargedUsd || (entry.billing !== 'paid' && input.chargedUsd !== 0)) throw new BudgetError('BUDGET_CHARGE_INVALID')
    entry.chargedUsd = input.chargedUsd
    entry.knownChargedUsd = input.chargedUsd
    entry.state = 'settled'
  })
}
export async function markUnknownCharge(store: BudgetStore, invocationId: string, knownChargedUsd = 0): Promise<SharedBudgetLedger> {
  const input = ChargeSchema.parse({ invocationId, chargedUsd: knownChargedUsd })
  return store.update(async ledger => {
    const entry = ledger.entries.find(row => row.invocationId === input.invocationId)
    if (entry === undefined) throw new BudgetError('BUDGET_INVOCATION_MISSING')
    if (entry.state === 'settled' || (entry.billing !== 'paid' && input.chargedUsd !== 0)) throw new BudgetError('BUDGET_CHARGE_INVALID')
    entry.knownChargedUsd = Math.max(entry.knownChargedUsd, input.chargedUsd)
    entry.state = 'unknown'
  })
}

export interface DispatchControl {
  signal: AbortSignal
  maxRetries: 0
  maxOutputTokens?: number
}
export interface PricedDispatchResult<T> {
  value: T
  chargedUsd: number | null
  knownChargedUsd: number
}
export async function invokeWithBudget<T>(store: BudgetStore, plan: InvocationPlan, dispatch: (control: DispatchControl) => Promise<PricedDispatchResult<T>>): Promise<T> {
  await reserveInvocation(store, plan)
  const cell = await store.readCell(plan.cellId)
  const controller = new AbortController()
  const remaining = cell.deadlineAt - Date.now()
  if (remaining <= 0) {
    await settleInvocation(store, plan.invocationId, 0)
    throw new BudgetError('BUDGET_CELL_EXPIRED')
  }
  const timer = setTimeout(() => controller.abort(new BudgetError('BUDGET_CELL_EXPIRED')), remaining)
  timer.unref()
  try {
    const result = await dispatch({ signal: controller.signal, maxRetries: 0, ...(plan.maxOutputTokens === undefined ? {} : { maxOutputTokens: plan.maxOutputTokens }) })
    UsdSchema.parse(result.knownChargedUsd)
    if (plan.billing !== 'paid') await settleInvocation(store, plan.invocationId, 0)
    else if (result.chargedUsd === null) await markUnknownCharge(store, plan.invocationId, result.knownChargedUsd)
    else {
      UsdSchema.parse(result.chargedUsd)
      if (result.chargedUsd < result.knownChargedUsd) throw new BudgetError('BUDGET_CHARGE_INVALID')
      await settleInvocation(store, plan.invocationId, result.chargedUsd)
    }
    if (controller.signal.aborted) throw new BudgetError('BUDGET_CELL_EXPIRED')
    return result.value
  } catch (error) {
    const entry = (await store.read()).entries.find(row => row.invocationId === plan.invocationId)
    if (entry?.state !== 'settled' && plan.billing !== 'paid') await settleInvocation(store, plan.invocationId, 0)
    else if (entry?.state !== 'settled') {
      const observations = readObservedUsage(error)
      const cost = observations === undefined ? null : priceObservedUsage(observations)
      if (cost?.chargedUsd !== null && cost?.chargedUsd !== undefined) await settleInvocation(store, plan.invocationId, cost.chargedUsd)
      else await markUnknownCharge(store, plan.invocationId, Math.max(entry?.knownChargedUsd ?? 0, cost?.knownChargedUsd ?? 0))
    }
    throw error
  } finally { clearTimeout(timer) }
}
