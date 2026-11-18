import { mkdtemp, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { getUsageObservations, observeUsageError } from '../../../packages/lexaflow-library/src/adapters/ai/usage.ts'
import { BudgetStore } from './ledger.ts'
import { budgetSummary } from './schema.ts'
import { invokeWithBudget } from './reservations.ts'
import { priceObservedUsage } from './usage.ts'
import type { InvocationPlan } from '../live-policy.ts'
const directories: string[] = []
afterEach(async () => { await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))) })
async function setup() {
  const directory = await mkdtemp(resolve('tests/compat/.work/dispatch-')); directories.push(directory)
  const store = new BudgetStore(directory, 'fake-dispatch-test')
  await store.initialize()
  await store.openCell({ cellId: 'cell', tool: 'lexaflow', provider: 'anthropic', model: 'fake' })
  return store
}
const plan: InvocationPlan = { invocationId: 'dispatch', runId: 'run', cellId: 'cell', tool: 'lexaflow', purpose: 'generation', provider: 'anthropic', model: 'fake', billing: 'paid', liveCallsAllowed: true, sdkRetries: 0, maxInputTokens: 1000, maxOutputTokens: 1000, outputBoundSupported: true, pricing: { version: 'fake-v1', inputUsdPerMillion: 1, outputUsdPerMillion: 1 } }
it('persists admission before dispatch and supplies finite controls with retries disabled', async () => {
  const store = await setup()
  let calls = 0
  const result = await invokeWithBudget(store, plan, async control => {
    calls++
    expect((await store.read()).entries).toMatchObject([{ invocationId: 'dispatch', state: 'reserved', reservedUsd: 0.002 }])
    expect(control.maxRetries).toBe(0)
    expect(control.maxOutputTokens).toBe(1000)
    expect(control.signal.aborted).toBe(false)
    return { value: 'synthetic-result', chargedUsd: 0.001, knownChargedUsd: 0.001 }
  })
  expect(result).toBe('synthetic-result'); expect(calls).toBe(1)
  expect(budgetSummary(await store.read()).committedUsd).toBe(0.001)
})
it('does not dispatch when denied and freezes unknown failed attempts instead of charging zero', async () => {
  const store = await setup()
  let calls = 0
  const dispatch = async () => { calls++; throw new Error('FAKE_FAILURE') }
  await expect(invokeWithBudget(store, { ...plan, liveCallsAllowed: false }, dispatch)).rejects.toThrow('LIVE_VALIDATION_DENIED')
  expect(calls).toBe(0)
  await expect(invokeWithBudget(store, plan, dispatch)).rejects.toThrow('FAKE_FAILURE')
  expect(calls).toBe(1)
  expect(budgetSummary(await store.read())).toMatchObject({ committedUsd: 0.002, unknownPaidCharges: true })
  await expect(invokeWithBudget(store, { ...plan, invocationId: 'retry' }, dispatch)).rejects.toThrow('BUDGET_UNKNOWN_CHARGES')
  expect(calls).toBe(1)
})
it('keeps nullable usage distinct from known zero and aggregates only observed prices', () => {
  expect(priceObservedUsage([])).toEqual({ chargedUsd: null, knownChargedUsd: 0 })
  expect(priceObservedUsage([{ inputTokens: 1, outputTokens: 1, listPriceUsd: 0 }, { inputTokens: null, outputTokens: null }])).toEqual({ chargedUsd: null, knownChargedUsd: 0 })
  expect(priceObservedUsage([{ inputTokens: 1, outputTokens: 1, listPriceUsd: 0 }])).toEqual({ chargedUsd: 0, knownChargedUsd: 0 })
  expect(priceObservedUsage([{ inputTokens: 1, outputTokens: 1, listPriceUsd: 0.1 }, { inputTokens: null, outputTokens: null, listPriceUsd: null }])).toEqual({ chargedUsd: null, knownChargedUsd: 0.1 })
})

it('retains priced failed SDK attempts through the existing portable usage carrier', async () => {
  const store = await setup()
  await expect(invokeWithBudget(store, plan, async () => {
    throw observeUsageError(new Error('FAKE_PRICED_FAILURE'), [{ inputTokens: 100, outputTokens: 20, listPriceUsd: 0.003 }, { inputTokens: null, outputTokens: null }])
  })).rejects.toThrow('FAKE_PRICED_FAILURE')
  expect(budgetSummary(await store.read())).toMatchObject({ committedUsd: 0.003, unknownPaidCharges: true })
})

const nonPaidBilling: Array<'subscription' | 'free'> = ['subscription', 'free']
it.each(nonPaidBilling)('preserves %s failures and paid-equivalent usage without inventing incremental API charges', async billing => {
  const store = await setup()
  const observations = [{ inputTokens: 100, outputTokens: 20, listPriceUsd: 0.003 }]
  const failure = observeUsageError(new Error('FAKE_NON_PAID_FAILURE'), observations)
  await expect(invokeWithBudget(store, { ...plan, billing, pricing: null }, async () => { throw failure })).rejects.toBe(failure)
  expect(getUsageObservations(failure)).toEqual(observations)
  expect((await store.read()).entries).toMatchObject([{ billing, state: 'settled', reservedUsd: 0, chargedUsd: 0, knownChargedUsd: 0 }])
  expect(budgetSummary(await store.read())).toMatchObject({ committedUsd: 0, unknownPaidCharges: false })
})
it('charges a failed paid judge while preserving the original failure and observations', async () => {
  const store = await setup()
  const observations = [{ inputTokens: 100, outputTokens: 20, listPriceUsd: 0.003 }]
  const failure = observeUsageError(new Error('FAKE_JUDGE_FAILURE'), observations)
  await expect(invokeWithBudget(store, { ...plan, purpose: 'judge', model: 'independent-fake-judge' }, async () => { throw failure })).rejects.toBe(failure)
  expect(getUsageObservations(failure)).toEqual(observations)
  expect((await store.read()).entries).toMatchObject([{ purpose: 'judge', billing: 'paid', state: 'settled', chargedUsd: 0.003, knownChargedUsd: 0.003 }])
  expect(budgetSummary(await store.read())).toMatchObject({ committedUsd: 0.003, unknownPaidCharges: false })
})
it.each(nonPaidBilling)('settles successful %s work at zero incremental dollars while preserving its result', async billing => {
  const store = await setup()
  const value = { text: 'synthetic-result', paidEquivalentUsd: 0.003 }
  await expect(invokeWithBudget(store, { ...plan, billing, pricing: null }, async () => ({ value, chargedUsd: null, knownChargedUsd: 0.003 }))).resolves.toBe(value)
  expect((await store.read()).entries).toMatchObject([{ billing, state: 'settled', chargedUsd: 0, knownChargedUsd: 0 }])
})
