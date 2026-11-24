import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, readdir, rename } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { withWriteResources } from '../../../packages/lexaflow-library/src/lock/coordinator.ts'
import { CellSchema, IdentifierSchema, LedgerIdentitySchema, SharedBudgetLedgerSchema, type BudgetCell, type SharedBudgetLedger } from './schema.ts'

export const validationStateDirectory = resolve(import.meta.dirname, '../state/validation')
export class BudgetError extends Error {
  readonly code: string
  constructor(code: string) { super(code); this.code = code; this.name = 'BudgetError' }
}
function missing(error: unknown): boolean { return error instanceof Error && 'code' in error && error.code === 'ENOENT' }
async function durableJson(path: string, value: unknown, exclusive = false): Promise<void> {
  const file = await open(path, exclusive ? 'wx' : 'w', 0o600)
  try { await file.writeFile(`${JSON.stringify(value, null, 2)}\n`); await file.sync() }
  finally { await file.close() }
}
async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, 'r')
  try { await handle.sync() } finally { await handle.close() }
}
function cellFilename(cellId: string): string { return `${createHash('sha256').update(cellId).digest('hex')}.json` }

export class BudgetStore {
  readonly directory: string
  readonly ledgerId: string
  readonly authorizedUsd: 10 | 20
  constructor(directory = validationStateDirectory, ledgerId = 'lexaflow-validation-2026-11', authorizedUsd: 10 | 20 = 20) {
    IdentifierSchema.parse(ledgerId)
    this.authorizedUsd = authorizedUsd
    this.ledgerId = ledgerId
    this.directory = resolve(directory)
  }
  private async serialized<T>(operation: () => Promise<T>): Promise<T> {
    return withWriteResources([join(this.directory, 'ledger.json')], operation)
  }
  async initialize(): Promise<SharedBudgetLedger> {
    return this.serialized(async () => {
      const files = await readdir(this.directory)
      if (files.includes('identity.json')) return this.readUnlocked()
      if (files.some(name => name !== 'ledger.json.lexaflow-write' && !/^ledger\.json\.lexaflow-write\.[0-9a-f-]{36}\.stage$/.test(name))) throw new BudgetError('BUDGET_AMBIGUOUS_INITIALIZATION')
      await durableJson(join(this.directory, 'identity.json'), { version: 1, ledgerId: this.ledgerId }, true)
      await syncDirectory(this.directory)
      const ledger = SharedBudgetLedgerSchema.parse({ version: 1, ledgerId: this.ledgerId, authorizedUsd: this.authorizedUsd, admissionUsd: this.authorizedUsd - 2, reserveUsd: 2, entries: [] })
      await mkdir(join(this.directory, 'cells'), { mode: 0o700 })
      await this.writeUnlocked(ledger)
      return ledger
    })
  }
  private async readUnlocked(): Promise<SharedBudgetLedger> {
    try {
      const identity = LedgerIdentitySchema.parse(JSON.parse(await readFile(join(this.directory, 'identity.json'), 'utf8')))
      const ledger = SharedBudgetLedgerSchema.parse(JSON.parse(await readFile(join(this.directory, 'ledger.json'), 'utf8')))
      if (ledger.authorizedUsd !== this.authorizedUsd || identity.ledgerId !== this.ledgerId || ledger.ledgerId !== this.ledgerId) throw new BudgetError('BUDGET_IDENTITY_MISMATCH')
      const files = await readdir(this.directory)
      if (files.some(name => name.startsWith('pending-'))) throw new BudgetError('BUDGET_AMBIGUOUS_WRITE')
      const cells = await this.cellsUnlocked()
      for (const cellId of new Set(ledger.entries.map(entry => entry.cellId))) {
        const cell = cells.find(item => item.cellId === cellId)
        if (cell === undefined) throw new BudgetError('BUDGET_CELL_CORRUPT')
        const entries = ledger.entries.filter(entry => entry.cellId === cellId)
        if (entries.length > cell.maxRequests || entries.some(entry => entry.tool !== cell.tool)) throw new BudgetError('BUDGET_CELL_CORRUPT')
      }
      return ledger
    } catch (error) {
      if (error instanceof BudgetError) throw error
      throw new BudgetError(missing(error) ? 'BUDGET_STATE_MISSING' : 'BUDGET_STATE_INVALID')
    }
  }
  async read(): Promise<SharedBudgetLedger> { return this.serialized(() => this.readUnlocked()) }
  private async writeUnlocked(ledger: SharedBudgetLedger): Promise<void> {
    SharedBudgetLedgerSchema.parse(ledger)
    const pending = join(this.directory, `pending-${randomUUID()}.json`)
    try {
      await durableJson(pending, ledger, true)
      await rename(pending, join(this.directory, 'ledger.json'))
      await syncDirectory(this.directory)
    } catch {
      throw new BudgetError('BUDGET_WRITE_UNCERTAIN')
    }
  }
  async update(operation: (ledger: SharedBudgetLedger, cell: (cellId: string) => Promise<BudgetCell>) => Promise<void>): Promise<SharedBudgetLedger> {
    return this.serialized(async () => {
      const ledger = await this.readUnlocked()
      const before = structuredClone(ledger)
      await operation(ledger, cellId => this.cellUnlocked(cellId))
      SharedBudgetLedgerSchema.parse(ledger)
      if (ledger.entries.slice(before.entries.length).some(entry => entry.state !== 'reserved' || entry.knownChargedUsd !== 0)) throw new BudgetError('BUDGET_HISTORY_CHANGED')
      if (ledger.authorizedUsd !== before.authorizedUsd || ledger.ledgerId !== before.ledgerId || ledger.entries.length < before.entries.length) throw new BudgetError('BUDGET_HISTORY_CHANGED')
      for (const [index, previous] of before.entries.entries()) {
        const current = ledger.entries[index]
        if (current === undefined) throw new BudgetError('BUDGET_HISTORY_CHANGED')
        const { state: _oldState, chargedUsd: _oldCharge, knownChargedUsd: oldKnown, ...oldIdentity } = previous
        const { state: _state, chargedUsd: _charge, knownChargedUsd: known, ...identity } = current
        if (JSON.stringify(identity) !== JSON.stringify(oldIdentity) || known < oldKnown
          || (previous.state === 'unknown' && current.state === 'reserved')
          || (previous.state === 'settled' && JSON.stringify(current) !== JSON.stringify(previous))) throw new BudgetError('BUDGET_HISTORY_CHANGED')
      }
      await this.writeUnlocked(ledger)
      return ledger
    })
  }
  private async cellsUnlocked(): Promise<BudgetCell[]> {
    const cells: BudgetCell[] = []
    for (const name of await readdir(join(this.directory, 'cells'))) {
      const cell = CellSchema.parse(JSON.parse(await readFile(join(this.directory, 'cells', name), 'utf8')))
      if (name !== cellFilename(cell.cellId) || cells.some(row => row.cellId === cell.cellId || (this.ledgerId !== 'release-haiku' && row.tool === cell.tool && row.provider === cell.provider && row.model === cell.model))) throw new BudgetError('BUDGET_CELL_CORRUPT')
      cells.push(cell)
    }
    return cells
  }
  async readCell(cellId: string): Promise<BudgetCell> {
    return this.serialized(async () => { await this.readUnlocked(); return this.cellUnlocked(cellId) })
  }
  private async cellUnlocked(cellId: string): Promise<BudgetCell> {
    IdentifierSchema.parse(cellId)
    const cell = CellSchema.parse(JSON.parse(await readFile(join(this.directory, 'cells', cellFilename(cellId)), 'utf8')))
    if (cell.cellId !== cellId) throw new BudgetError('BUDGET_CELL_CORRUPT')
    return cell
  }
  async openCell(input: Pick<BudgetCell, 'cellId' | 'tool' | 'provider' | 'model'> & { maxRequests?: number }, now = Date.now()): Promise<BudgetCell> {
    return this.serialized(async () => {
      await this.readUnlocked()
      const desired = CellSchema.parse({ ...input, version: 1, maxRequests: input.maxRequests ?? 20, startedAt: now, deadlineAt: now + 600_000 })
      try {
        const cell = await this.cellUnlocked(desired.cellId)
        if (cell.tool !== desired.tool || cell.provider !== desired.provider || cell.model !== desired.model || cell.maxRequests !== desired.maxRequests) throw new BudgetError('BUDGET_CELL_IDENTITY_MISMATCH')
        return cell
      } catch (error) { if (!missing(error)) throw error }
      if (this.ledgerId !== 'release-haiku' && (await this.cellsUnlocked()).some(cell => cell.tool === desired.tool && cell.provider === desired.provider && cell.model === desired.model)) throw new BudgetError('BUDGET_CELL_ALIAS_REFUSED')
      await durableJson(join(this.directory, 'cells', cellFilename(desired.cellId)), desired, true)
      await syncDirectory(join(this.directory, 'cells'))
      return desired
    })
  }
}
