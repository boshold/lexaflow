import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BudgetStore } from './ledger.ts'
import { budgetSummary, SharedBudgetLedgerSchema } from './schema.ts'
import { markUnknownCharge, reserveInvocation, settleInvocation } from './reservations.ts'
import type { InvocationPlan } from '../live-policy.ts'

const directories: string[] = []
afterEach(async () => { await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))) })
async function setup(authorizedUsd: 10 | 20 = 20) {
  const directory = await mkdtemp(resolve('tests/compat/.work/budget-'))
  directories.push(directory)
  const store = new BudgetStore(directory, 'validation-test', authorizedUsd)
  await store.initialize()
  await store.openCell({ cellId: 'lexaflow-api', tool: 'lexaflow', provider: 'anthropic', model: 'fake-generator' })
  await store.openCell({ cellId: 'fixture-api', tool: 'fixture', provider: 'anthropic', model: 'fake-generator' })
  return store
}
function plan(invocationId: string, reservedUsd = 1): InvocationPlan {
  return { invocationId, runId: 'run-1', cellId: 'lexaflow-api', tool: 'lexaflow', purpose: 'generation', provider: 'anthropic', model: 'fake-generator', billing: 'paid', liveCallsAllowed: true, sdkRetries: 0, maxInputTokens: 1000, maxOutputTokens: 1000, outputBoundSupported: true, pricing: { version: 'fake-v1', inputUsdPerMillion: reservedUsd * 500, outputUsdPerMillion: reservedUsd * 500 } }
}
function worker(store: BudgetStore, operation: string, payload: string) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveResult, reject) => {
    const child = spawn(process.execPath, ['tests/compat/budget/reserve-worker.ts', store.directory, store.ledgerId, operation, payload], { cwd: resolve('.'), env: { PATH: process.env.PATH, NODE_OPTIONS: `--import=${resolve('tests/setup/offline.mjs')}` }, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''; let stderr = ''
    child.stdout.on('data', chunk => { stdout += String(chunk) }); child.stderr.on('data', chunk => { stderr += String(chunk) })
    child.once('error', reject); child.once('close', code => { resolveResult({ code, stdout, stderr }) })
  })
}
describe('durable shared validation budget', () => {
  it('enforces the release allowance across reopen and rejects an increased ceiling', async () => {
    const store = await setup(10)
    await reserveInvocation(store, plan('eight', 8))
    await expect(reserveInvocation(store, plan('over', 0.01))).rejects.toThrow('BUDGET_ADMISSION_EXHAUSTED')
    await expect(new BudgetStore(store.directory, store.ledgerId).initialize()).rejects.toThrow('BUDGET_IDENTITY_MISMATCH')
  })
  it('keeps one identity and refuses missing/corrupt state instead of resetting', async () => {
    const store = await setup()
    await reserveInvocation(store, plan('first'))
    await expect(store.initialize()).resolves.toMatchObject({ ledgerId: 'validation-test', entries: [{ invocationId: 'first' }] })
    await expect(new BudgetStore(store.directory, 'new-identity').initialize()).rejects.toThrow('BUDGET_IDENTITY_MISMATCH')
    const ledgerPath = join(store.directory, 'ledger.json')
    await writeFile(ledgerPath, '{broken')
    await expect(store.initialize()).rejects.toThrow('BUDGET_STATE_INVALID')
    expect(await readFile(ledgerPath, 'utf8')).toBe('{broken')
    await unlink(ledgerPath)
    await expect(store.initialize()).rejects.toThrow('BUDGET_STATE_MISSING')
  })
  it('refuses ambiguous partial initialization and pending writes without deleting evidence', async () => {
    const directory = await mkdtemp(resolve('tests/compat/.work/budget-')); directories.push(directory)
    const store = new BudgetStore(directory, 'validation-test')
    await writeFile(join(directory, 'ledger.json'), '{}')
    await expect(store.initialize()).rejects.toThrow('BUDGET_AMBIGUOUS_INITIALIZATION')
    const active = await setup()
    await writeFile(join(active.directory, 'pending-crash.json'), 'evidence')
    await expect(active.read()).rejects.toThrow('BUDGET_AMBIGUOUS_WRITE')
    expect(await readFile(join(active.directory, 'pending-crash.json'), 'utf8')).toBe('evidence')
  })
  it('uses final charges, shared admission and the contingency only as headroom', async () => {
    const store = await setup()
    await reserveInvocation(store, plan('committed', 1))
    await settleInvocation(store, 'committed', 17)
    await expect(reserveInvocation(store, plan('too-large', 2))).rejects.toThrow('BUDGET_ADMISSION_EXHAUSTED')
    await reserveInvocation(store, { ...plan('other-tool'), tool: 'fixture', cellId: 'fixture-api' })
    expect(budgetSummary(await store.read())).toMatchObject({ committedUsd: 18, availableAdmissionUsd: 0 })
    await expect(reserveInvocation(store, plan('reserve-is-not-pool', 0.01))).rejects.toThrow('BUDGET_ADMISSION_EXHAUSTED')
    await settleInvocation(store, 'other-tool', 3)
    expect(budgetSummary(await store.read()).committedUsd).toBe(20)
    await expect(reserveInvocation(store, plan('no-top-up'))).rejects.toThrow('BUDGET_ADMISSION_EXHAUSTED')
  })
  it('retains unknown charges, freezes paid admission and reconciles idempotently', async () => {
    const store = await setup()
    await reserveInvocation(store, plan('failed'))
    await markUnknownCharge(store, 'failed', 2)
    expect(budgetSummary(await new BudgetStore(store.directory, store.ledgerId).read())).toMatchObject({ committedUsd: 2, unknownPaidCharges: true })
    await expect(reserveInvocation(store, plan('blocked'))).rejects.toThrow('BUDGET_UNKNOWN_CHARGES')
    await expect(settleInvocation(store, 'failed', 1)).rejects.toThrow('BUDGET_CHARGE_INVALID')
    await settleInvocation(store, 'failed', 2)
    await settleInvocation(store, 'failed', 2)
    await expect(settleInvocation(store, 'failed', 3)).rejects.toThrow('BUDGET_SETTLEMENT_CONFLICT')
    await reserveInvocation(store, plan('next'))
    await expect(reserveInvocation(store, plan('next'))).rejects.toThrow('BUDGET_INVOCATION_EXISTS')
    expect((await store.read()).entries).toHaveLength(2)
  })
  it('charges paid judges to a subscription cell without inventing subscription dollars', async () => {
    const store = await setup()
    await reserveInvocation(store, { ...plan('subscription'), billing: 'subscription', pricing: null })
    await settleInvocation(store, 'subscription', 0)
    await reserveInvocation(store, { ...plan('judge'), purpose: 'judge', model: 'different-judge' })
    expect(budgetSummary(await store.read()).committedUsd).toBe(1)
    expect((await store.read()).entries.map(entry => entry.cellId)).toEqual(['lexaflow-api', 'lexaflow-api'])
    await expect(settleInvocation(store, 'subscription', 1)).rejects.toThrow('BUDGET_SETTLEMENT_CONFLICT')
  })
  it('serializes simultaneous processes so combined reservations cannot overspend', async () => {
    const store = await setup()
    const results = await Promise.all(Array.from({ length: 6 }, (_, index) => worker(store, 'reserve', JSON.stringify(plan(`parallel-${index}`, 4)))))
    const passed = results.filter(result => result.code === 0)
    expect(passed.length).toBe(4)
    expect(results.filter(result => result.code !== 0).every(result => result.stderr.includes('BUDGET_ADMISSION_EXHAUSTED'))).toBe(true)
    expect(budgetSummary(await store.read()).committedUsd).toBe(16)
  })
  it('recovers a dead writer and conserves a reservation across abrupt process exit', async () => {
    const store = await setup()
    const marker = join(store.directory, 'crash-marker')
    expect((await worker(store, 'crash-lock', marker)).code).toBe(23)
    expect(await readFile(marker, 'utf8')).toBe('locked')
    expect((await store.read()).entries).toHaveLength(0)
    const crashed = await worker(store, 'crash-reserved', JSON.stringify(plan('crashed')))
    expect(crashed.code).toBe(24)
    expect((await store.read()).entries).toMatchObject([{ invocationId: 'crashed', state: 'reserved', chargedUsd: null }])
    await expect(reserveInvocation(store, plan('crashed'))).rejects.toThrow('BUDGET_INVOCATION_EXISTS')
    await markUnknownCharge(store, 'crashed')
    expect(budgetSummary(await store.read()).committedUsd).toBe(1)
  })
  it('keeps immutable cell identity, finite request counts and original deadline on reruns', async () => {
    const store = await setup()
    const cell = await store.openCell({ cellId: 'short-cell', tool: 'lexaflow', provider: 'anthropic', model: 'short-generator', maxRequests: 2 }, 1_000)
    const again = await store.openCell({ cellId: 'short-cell', tool: 'lexaflow', provider: 'anthropic', model: 'short-generator', maxRequests: 2 }, 500_000)
    expect(again).toEqual(cell)
    await reserveInvocation(store, { ...plan('one'), cellId: 'short-cell' }, 1_001)
    await reserveInvocation(store, { ...plan('two'), cellId: 'short-cell', purpose: 'judge' }, 1_002)
    await expect(reserveInvocation(store, { ...plan('three'), cellId: 'short-cell' }, 1_003)).rejects.toThrow('BUDGET_CELL_REQUEST_LIMIT')
    await expect(reserveInvocation(store, { ...plan('expired'), cellId: 'short-cell' }, 601_000)).rejects.toThrow('BUDGET_CELL_EXPIRED')
    await expect(store.openCell({ cellId: 'short-cell', tool: 'lexaflow', provider: 'anthropic', model: 'short-generator', maxRequests: 20 })).rejects.toThrow('BUDGET_CELL_IDENTITY_MISMATCH')
  })
  it('counts all twenty invocations across reruns and rejects cell aliases', async () => {
    const store = await setup()
    for (let index = 0; index < 20; index++) {
      await reserveInvocation(store, { ...plan(`limited-${index}`), billing: 'subscription', pricing: null, purpose: index % 2 ? 'judge' : 'generation' })
    }
    const restarted = new BudgetStore(store.directory, store.ledgerId)
    await expect(reserveInvocation(restarted, { ...plan('twenty-first'), billing: 'subscription', pricing: null })).rejects.toThrow('BUDGET_CELL_REQUEST_LIMIT')
    await expect(restarted.openCell({ cellId: 'renamed-cell', tool: 'lexaflow', provider: 'anthropic', model: 'fake-generator' })).rejects.toThrow('BUDGET_CELL_ALIAS_REFUSED')
    await expect(reserveInvocation(store, plan('bad-clock'), NaN)).rejects.toThrow()
  })
  it('does not let mutation erase history or a prior unknown charge', async () => {
    const store = await setup()
    await reserveInvocation(store, plan('kept'))
    await markUnknownCharge(store, 'kept')
    const before = await readFile(join(store.directory, 'ledger.json'), 'utf8')
    await expect(store.update(async ledger => { ledger.entries = [] })).rejects.toThrow('BUDGET_HISTORY_CHANGED')
    await expect(store.update(async ledger => { const entry = ledger.entries[0]; if (entry) entry.state = 'reserved' })).rejects.toThrow('BUDGET_HISTORY_CHANGED')
    expect(await readFile(join(store.directory, 'ledger.json'), 'utf8')).toBe(before)
    expect(() => SharedBudgetLedgerSchema.parse({ ...JSON.parse(before), authorizedUsd: 40 })).toThrow()
  })
})
