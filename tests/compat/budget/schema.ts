import { z } from 'zod'

export const IdentifierSchema = z.string().min(1).max(160).regex(/^[A-Za-z0-9][A-Za-z0-9_.:@/-]*$/)
export const UsdSchema = z.number().finite().nonnegative().max(1_000_000)
export const BudgetEntrySchema = z.object({
  invocationId: IdentifierSchema, runId: IdentifierSchema, cellId: IdentifierSchema,
  tool: z.enum(['lexaflow', 'fixture']), purpose: z.enum(['generation', 'review', 'repair', 'judge']),
  provider: IdentifierSchema, model: IdentifierSchema, billing: z.enum(['free', 'paid', 'subscription']),
  pricingVersion: IdentifierSchema.nullable(), reservedUsd: UsdSchema, knownChargedUsd: UsdSchema,
  chargedUsd: UsdSchema.nullable(), state: z.enum(['reserved', 'settled', 'unknown']),
}).strict().superRefine((entry, context) => {
  if ((entry.state === 'settled') !== (entry.chargedUsd !== null)) context.addIssue({ code: 'custom', message: 'Only settled entries have a final charge' })
  if (entry.chargedUsd !== null && entry.chargedUsd < entry.knownChargedUsd) context.addIssue({ code: 'custom', message: 'Settlement cannot erase known charges' })
  if (entry.billing === 'paid' && (entry.pricingVersion === null || entry.reservedUsd <= 0)) context.addIssue({ code: 'custom', message: 'Paid entries require known pricing and a positive reservation' })
  if (entry.billing !== 'paid' && (entry.reservedUsd !== 0 || entry.knownChargedUsd !== 0 || (entry.chargedUsd !== null && entry.chargedUsd !== 0))) context.addIssue({ code: 'custom', message: 'Free and subscription entries have zero incremental API charges' })
})
export const SharedBudgetLedgerSchema = z.object({
  version: z.literal(1), ledgerId: IdentifierSchema,
  authorizedUsd: z.union([z.literal(10), z.literal(20)]), admissionUsd: z.union([z.literal(8), z.literal(18)]), reserveUsd: z.literal(2),
  entries: z.array(BudgetEntrySchema),
}).strict().superRefine((ledger, context) => {
  if (ledger.admissionUsd + ledger.reserveUsd !== ledger.authorizedUsd) context.addIssue({ code: 'custom', message: 'Budget allowances must balance' })
  if (new Set(ledger.entries.map(entry => entry.invocationId)).size !== ledger.entries.length) context.addIssue({ code: 'custom', message: 'Invocation IDs must be unique' })
})
export const CellSchema = z.object({
  version: z.literal(1), cellId: IdentifierSchema, tool: z.enum(['lexaflow', 'fixture']),
  provider: IdentifierSchema, model: IdentifierSchema,
  startedAt: z.number().int().nonnegative(), deadlineAt: z.number().int().positive(),
  maxRequests: z.number().int().positive().max(20),
}).strict().refine(cell => cell.deadlineAt === cell.startedAt + 600_000, 'Cell deadline must be exactly ten minutes after start')
export const LedgerIdentitySchema = z.object({ version: z.literal(1), ledgerId: IdentifierSchema }).strict()
export type BudgetEntry = z.infer<typeof BudgetEntrySchema>
export type SharedBudgetLedger = z.infer<typeof SharedBudgetLedgerSchema>
export type BudgetCell = z.infer<typeof CellSchema>

export function usdUnits(value: number): bigint {
  UsdSchema.parse(value)
  return BigInt(Math.ceil(value * 1_000_000_000))
}
export function committedUnits(ledger: SharedBudgetLedger): bigint {
  return ledger.entries.reduce((sum, entry) => sum + usdUnits(entry.state === 'settled' ? entry.chargedUsd ?? 0 : Math.max(entry.reservedUsd, entry.knownChargedUsd)), 0n)
}
export function budgetSummary(ledger: SharedBudgetLedger) {
  SharedBudgetLedgerSchema.parse(ledger)
  const committed = committedUnits(ledger)
  const available = usdUnits(ledger.admissionUsd) - committed
  return { ledgerId: ledger.ledgerId, committedUsd: Number(committed) / 1_000_000_000, availableAdmissionUsd: Number(available > 0n ? available : 0n) / 1_000_000_000, unknownPaidCharges: ledger.entries.some(entry => entry.billing === 'paid' && entry.state === 'unknown') }
}
