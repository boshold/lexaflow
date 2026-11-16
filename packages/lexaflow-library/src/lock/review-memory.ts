import { hash } from './hasher.js'

const NONE: ReadonlySet<string> = new Set()

/** Stored review memory of one locale: `<hash of the value>:<sorted accepted checks>` */
function parse(stored: string | undefined): { valueHash: string; checks: string[] } | undefined {
  const separator = stored?.indexOf(':') ?? -1
  if (stored === undefined || separator === -1) return undefined
  return { valueHash: stored.slice(0, separator), checks: stored.slice(separator + 1).split(',').filter(Boolean) }
}

/** Hash of the value the memory was written for. */
export function reviewMemoryValueHash(stored: string | undefined): string | undefined {
  return parse(stored)?.valueHash
}

/** Checks the reviewer accepted for exactly this value; empty when the memory is for another value. */
export function acceptedChecks(stored: string | undefined, value: string): ReadonlySet<string> {
  const memory = parse(stored)
  return memory?.valueHash === hash(value) ? new Set(memory.checks) : NONE
}

/**
 * Memory after the reviewer accepted `checks` for `value`: joins the checks of the same value, replaces the
 * memory of another value. Undefined when no check is accepted.
 */
export function withAcceptedChecks(stored: string | undefined, value: string, checks: Iterable<string>): string | undefined {
  const valueHash = hash(value)
  const memory = parse(stored)
  const all = new Set([...(memory?.valueHash === valueHash ? memory.checks : []), ...checks])
  if (all.size === 0) return memory?.valueHash === valueHash ? stored : undefined
  return `${valueHash}:${[...all].sort().join(',')}`
}

/** Both memories for the same value: their checks joined; otherwise undefined. */
export function joinReviewMemory(a: string | undefined, b: string | undefined): string | undefined {
  const left = parse(a)
  const right = parse(b)
  if (left === undefined || right === undefined || left.valueHash !== right.valueHash) return undefined
  return `${left.valueHash}:${[...new Set([...left.checks, ...right.checks])].sort().join(',')}`
}
