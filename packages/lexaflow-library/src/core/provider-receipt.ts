import type { AdapterUsage } from '../types/adapter.js'
import { isUnsentNetworkError } from '../utils/retry.js'
import { ConfigError } from './errors.js'
import { lstat, unlink, writeFile } from 'node:fs/promises'
import { hasCode } from '../utils/error-code.js'

export const providerReceiptSuffix = '.lexaflow-provider-pending'
export const unknownProviderCost = 'An interrupted translation may have incurred provider charges. Check the provider usage, then run lexaflow recover --acknowledge-provider-cost before sending more requests.'

/** An estimate without observed tokens does not prove the final charge. */
export function uncertainProviderCost(error: unknown, usage?: AdapterUsage): boolean {
  if (usage?.requests === 0 || usage?.costUsd === 0 || usage?.billing === 'free' || usage?.billing === 'subscription') return false
  if (usage && usage.costUsd !== null && usage.inputTokens !== null && usage.outputTokens !== null) return false
  if (error instanceof ConfigError || isUnsentNetworkError(error)) return false
  if (error instanceof Error) {
    const status = 'httpStatusCode' in error ? error.httpStatusCode : 'statusCode' in error ? error.statusCode : undefined
    if (typeof status === 'number' && status >= 400 && status < 500 && status !== 408) return false
    if ('error' in error && isUnsentNetworkError(error.error)) return false
  }
  return true
}

/** The project write lease serializes creation, clearing and acknowledgement. */
export async function createProviderReceipt(lockFile: string): Promise<void> {
  await writeFile(lockFile + providerReceiptSuffix, '', { flag: 'wx', mode: 0o600 })
}

export async function hasProviderReceipt(lockFile: string): Promise<boolean> {
  try {
    const stat = await lstat(lockFile + providerReceiptSuffix)
    if (!stat.isFile() || stat.size !== 0) throw new Error('Unexpected file at the provider receipt path')
    return true
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return false
    throw error
  }
}

export async function clearProviderReceipt(lockFile: string): Promise<void> {
  await unlink(lockFile + providerReceiptSuffix)
}
