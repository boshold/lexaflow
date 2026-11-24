import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ConfigError } from '../../../src/core/errors.js'
import { clearProviderReceipt, createProviderReceipt, hasProviderReceipt, providerReceiptSuffix, uncertainProviderCost } from '../../../src/core/provider-receipt.js'
import type { AdapterUsage } from '../../../src/types/adapter.js'

const interrupted = new Error('connection interrupted after submission')
const estimated: AdapterUsage = {
  requests: 1, inputTokens: null, outputTokens: null, costUsd: 0.02, paidEquivalentUsd: 0.02, model: 'test', billing: 'paid',
}

describe('uncertainProviderCost', () => {
  it.each([
    { requests: 0 },
    { costUsd: 0 },
    { billing: 'free' },
    { billing: 'subscription' },
    { inputTokens: 100, outputTokens: 10 },
  ] satisfies Partial<AdapterUsage>[])('settles a known charge with %j', usage => {
    expect(uncertainProviderCost(interrupted, { ...estimated, ...usage })).toBe(false)
  })

  it.each([
    {},
    { inputTokens: 100 },
    { outputTokens: 10 },
    { costUsd: null, inputTokens: 100, outputTokens: 10 },
  ] satisfies Partial<AdapterUsage>[])('retains the receipt when a charge cannot be established with %j', usage => {
    expect(uncertainProviderCost(interrupted, { ...estimated, ...usage })).toBe(true)
  })

  it.each([399, 408, 500])('retains the receipt after HTTP %d', statusCode => {
    expect(uncertainProviderCost(Object.assign(new Error('request failed'), { statusCode }))).toBe(true)
  })

  it.each([400, 401, 429, 499])('clears the receipt after a definitive HTTP %d refusal', httpStatusCode => {
    expect(uncertainProviderCost(Object.assign(new Error('request rejected'), { httpStatusCode }))).toBe(false)
  })

  it('uses the provider HTTP status before a wrapper status', () => {
    expect(uncertainProviderCost(Object.assign(new Error('request timed out'), { httpStatusCode: 408, statusCode: 400 }))).toBe(true)
    expect(uncertainProviderCost(Object.assign(new Error('request rejected'), { statusCode: 400 }))).toBe(false)
    expect(uncertainProviderCost({ statusCode: 400 })).toBe(true)
  })

  it('clears setup failures and unsent requests, including wrapped transport errors', () => {
    const unsent = Object.assign(new Error('host lookup failed'), { code: 'ENOTFOUND' })
    expect(uncertainProviderCost(new ConfigError('missing provider secret'))).toBe(false)
    expect(uncertainProviderCost(unsent)).toBe(false)
    expect(uncertainProviderCost(Object.assign(new Error('provider transport failure'), { error: unsent }))).toBe(false)
    expect(uncertainProviderCost(Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }))).toBe(true)
  })
})

describe('provider receipt file', () => {
  let dir: string
  let lockFile: string
  let receipt: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'lexaflow-provider-receipt-'))
    lockFile = join(dir, 'lexaflow.lock')
    receipt = lockFile + providerReceiptSuffix
  })

  afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

  it('creates a private empty receipt and refuses to overwrite it', async () => {
    await expect(hasProviderReceipt(lockFile)).resolves.toBe(false)
    await createProviderReceipt(lockFile)
    await expect(hasProviderReceipt(lockFile)).resolves.toBe(true)
    if (process.platform !== 'win32') expect((await stat(receipt)).mode & 0o777).toBe(0o600)
    await expect(createProviderReceipt(lockFile)).rejects.toMatchObject({ code: 'EEXIST' })
    await clearProviderReceipt(lockFile)
    await expect(hasProviderReceipt(lockFile)).resolves.toBe(false)
  })

  it('rejects a nonempty file or directory at the receipt path', async () => {
    await writeFile(receipt, 'unexpected contents')
    await expect(hasProviderReceipt(lockFile)).rejects.toThrow('Unexpected file at the provider receipt path')
    await rm(receipt)
    await mkdir(receipt)
    await expect(hasProviderReceipt(lockFile)).rejects.toThrow('Unexpected file at the provider receipt path')
  })
})
