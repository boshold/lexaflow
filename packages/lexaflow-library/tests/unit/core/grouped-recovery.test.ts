import { resolve } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { inspectGroupedProviderCost, inspectGroupedRecovery, recoverGroupedTransaction } from '../../../src/core/grouped-recovery.js'
import { clearProviderReceipt, hasProviderReceipt } from '../../../src/core/provider-receipt.js'
import { canonicalWriteResource, withWriteResources, type WriteLease } from '../../../src/lock/coordinator.js'
import { inspectPendingTransaction, recoverPendingTransaction, type TransactionInspection } from '../../../src/lock/recovery.js'

vi.mock('../../../src/core/provider-receipt.js', () => ({
  clearProviderReceipt: vi.fn(),
  hasProviderReceipt: vi.fn(),
}))
vi.mock('../../../src/lock/coordinator.js', () => ({
  canonicalWriteResource: vi.fn(),
  withWriteResources: vi.fn(),
}))
vi.mock('../../../src/lock/recovery.js', () => ({
  inspectPendingTransaction: vi.fn(),
  recoverPendingTransaction: vi.fn(),
}))

const cwd = resolve('project')
const anchor = resolve(cwd, 'real-state/lock.json')
const output = resolve(cwd, 'catalogs/fr.json')
const backup = resolve(cwd, 'previous/fr.json')
const context = {
  cwd: 'project',
  config: {
    lockFile: 'state/./lock.json', outputDir: 'out/../catalogs',
    targetLocales: [], sourceFiles: [], outputFormat: 'vue-i18n',
  },
}
const scope = {
  anchor, projectLockPath: anchor, resources: [anchor], projectRoots: [cwd, resolve(cwd, 'catalogs')],
}
const owner = { pid: 1, startedAt: '2026-11-01T00:00:00Z', token: 'test' }
const resources = [anchor, output, backup]
const lease: WriteLease = { resources, owner }
const result = { recovered: true, outcome: 'after', revision: 9 } as const
const transactionResources = [anchor, output, backup].map(path => ({
  path, stagedPath: `${path}.stage`, backupPath: `${path}.backup`,
  beforeHash: 'before', afterHash: 'after', replaced: false,
}))
const pending: TransactionInspection = {
  journal: {
    version: 1, id: 'transaction', owner, state: 'committing', locale: 'fr',
    projectLockPath: anchor, resources: transactionResources, beforeRevision: 8, afterRevision: 9,
  },
  journalPath: `${anchor}.journal`, ownerStatus: 'released', guards: [], outcome: 'after',
  resources: transactionResources.map(resource => ({ resource, currentHash: 'before', stageHash: 'after', backupHash: null })),
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(canonicalWriteResource).mockResolvedValue(anchor)
  vi.mocked(withWriteResources).mockImplementation(async (_paths, operation) => operation(lease))
  vi.mocked(inspectPendingTransaction).mockResolvedValue(pending)
  vi.mocked(recoverPendingTransaction).mockResolvedValue(result)
  vi.mocked(hasProviderReceipt).mockResolvedValue(true)
})

describe('grouped recovery scope', () => {
  it('inspects the canonical project lock and limits resources to project and output roots', async () => {
    expect(await inspectGroupedRecovery(context)).toBe(pending)
    expect(canonicalWriteResource).toHaveBeenCalledExactlyOnceWith(resolve(cwd, 'state/lock.json'))
    expect(inspectPendingTransaction).toHaveBeenCalledExactlyOnceWith(scope)
    expect(withWriteResources).not.toHaveBeenCalled()
  })

  it('resolves an omitted working directory against the process directory', async () => {
    expect(await inspectGroupedProviderCost({ config: context.config })).toBe(true)
    expect(canonicalWriteResource).toHaveBeenCalledExactlyOnceWith(resolve(process.cwd(), 'state/lock.json'))
    expect(hasProviderReceipt).toHaveBeenCalledExactlyOnceWith(anchor)
    expect(inspectPendingTransaction).not.toHaveBeenCalled()
  })

  it('rejects an invalid recovery config before inspecting the journal', async () => {
    await expect(inspectGroupedRecovery({ ...context, config: { ...context.config, lockFile: 2 } })).rejects.toThrow('lockFile')
    expect(canonicalWriteResource).not.toHaveBeenCalled()
  })

  it('leases journal resources together with the canonical anchor before updating the receipt', async () => {
    const signal = new AbortController().signal
    const control = { signal, timeoutMs: 99, acknowledgeProviderCost: true }
    expect(await recoverGroupedTransaction(context, control)).toEqual({ ...result, providerCost: 'acknowledged' })
    expect(withWriteResources).toHaveBeenCalledExactlyOnceWith(resources, expect.any(Function), control)
    expect(recoverPendingTransaction).toHaveBeenCalledExactlyOnceWith({ ...scope, resources, lease })
    expect(clearProviderReceipt).toHaveBeenCalledExactlyOnceWith(anchor)
    expect(recoverPendingTransaction).toHaveBeenCalledBefore(vi.mocked(clearProviderReceipt))
  })

  it('only leases the anchor when there is no journal and reports no receipt', async () => {
    const absent = { recovered: false, outcome: 'none', revision: null } as const
    vi.mocked(inspectPendingTransaction).mockResolvedValue(null)
    vi.mocked(recoverPendingTransaction).mockResolvedValue(absent)
    vi.mocked(hasProviderReceipt).mockResolvedValue(false)
    expect(await recoverGroupedTransaction(context)).toEqual(absent)
    expect(withWriteResources).toHaveBeenCalledExactlyOnceWith([anchor], expect.any(Function), undefined)
    expect(recoverPendingTransaction).toHaveBeenCalledExactlyOnceWith({ ...scope, lease })
    expect(clearProviderReceipt).not.toHaveBeenCalled()
  })

  it('leaves the receipt pending unless acknowledgement is explicit', async () => {
    expect(await recoverGroupedTransaction(context)).toEqual({ ...result, providerCost: 'unknown' })
    expect(await recoverGroupedTransaction(context, { acknowledgeProviderCost: false })).toEqual({ ...result, providerCost: 'unknown' })
    expect(clearProviderReceipt).not.toHaveBeenCalled()
  })

  it('does not clear a provider receipt after a failed recovery', async () => {
    vi.mocked(recoverPendingTransaction).mockRejectedValue(new Error('transaction conflict'))
    await expect(recoverGroupedTransaction(context, { acknowledgeProviderCost: true })).rejects.toThrow('transaction conflict')
    expect(hasProviderReceipt).not.toHaveBeenCalled()
    expect(clearProviderReceipt).not.toHaveBeenCalled()
  })
})
