import { writeFile } from 'node:fs/promises'
import { z } from 'zod'
import { BudgetStore } from './ledger.ts'
import { reserveInvocation } from './reservations.ts'
import { InvocationPlanSchema } from '../live-policy.ts'

const [directory, identity, operation, payload] = z.tuple([z.string(), z.string(), z.enum(['reserve', 'crash-lock', 'crash-reserved']), z.string()]).parse(process.argv.slice(2))
const store = new BudgetStore(directory, identity)
if (operation === 'crash-lock') {
  await store.update(async () => { await writeFile(payload, 'locked'); process.exit(23) })
} else {
  const entry = await reserveInvocation(store, InvocationPlanSchema.parse(JSON.parse(payload)))
  process.stdout.write(JSON.stringify({ invocationId: entry.invocationId, state: entry.state }))
  if (operation === 'crash-reserved') process.exit(24)
}
