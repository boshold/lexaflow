import { randomUUID } from 'node:crypto'
import { promises as fs, readFileSync, readlinkSync } from 'node:fs'
import { hostname } from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { z } from 'zod'

// Imported by child processes without a loader: no relative imports in this file.
/** Host, machine, boot, PID namespace and kernel start ticks of a guard owner; absent in older guard files. */
export interface OwnerIdentity {
  readonly hostname?: string
  readonly machineId?: string
  readonly bootId?: string
  readonly pidNamespace?: string
  readonly processStart?: string
}

export interface LocalIdentity extends OwnerIdentity {
  readonly hostname: string
  /** `/proc` belongs to this process's PID namespace (its `self` is our pid); otherwise start ticks prove nothing */
  readonly procTrusted: boolean
}

export interface ProcessProbe {
  exists(pid: number): 'yes' | 'no' | 'unknown'
  startTicks(pid: number): string | undefined
}

export type Liveness = 'alive' | 'dead' | 'unknown'

function readOptional(read: () => string): string | undefined {
  try { return read().trim() || undefined } catch { return undefined }
}

/** Fields after `comm` of /proc/<pid>/stat; comm may contain spaces and parentheses */
function statFields(pid: number | 'self'): { pid: string | undefined; fields: string[] } {
  const stat = readOptional(() => readFileSync(`/proc/${pid}/stat`, 'utf8'))
  if (stat === undefined) return { pid: undefined, fields: [] }
  return { pid: stat.slice(0, stat.indexOf(' ')), fields: stat.slice(stat.lastIndexOf(')') + 2).split(' ') }
}

/** Start time in clock ticks since boot (field 22 of /proc/<pid>/stat) */
function startTicks(pid: number | 'self'): string | undefined {
  const ticks = statFields(pid).fields[19]
  return ticks !== undefined && /^\d+$/.test(ticks) ? ticks : undefined
}

export const systemProbe: ProcessProbe = {
  exists(pid) {
    try { process.kill(pid, 0); return 'yes' }
    catch (error) { return hasCode(error, 'ESRCH') ? 'no' : 'unknown' }
  },
  startTicks,
}

let local: LocalIdentity | undefined
export function localIdentity(): LocalIdentity {
  if (local !== undefined) return local
  const linux = process.platform === 'linux'
  const procTrusted = linux && statFields('self').pid === String(process.pid)
  const fields: OwnerIdentity = {
    ...linux ? optional('bootId', readOptional(() => readFileSync('/proc/sys/kernel/random/boot_id', 'utf8'))) : {},
    ...linux ? optional('machineId', readOptional(() => readFileSync('/etc/machine-id', 'utf8'))) : {},
    ...procTrusted ? optional('pidNamespace', readOptional(() => readlinkSync('/proc/self/ns/pid'))) : {},
    ...procTrusted ? optional('processStart', startTicks('self')) : {},
  }
  local = { hostname: hostname(), procTrusted, ...fields }
  return local
}

function optional<K extends keyof OwnerIdentity>(key: K, value: string | undefined): Partial<Record<K, string>> {
  const result: Partial<Record<K, string>> = {}
  if (value !== undefined) result[key] = value
  return result
}

/**
 * Conservative liveness of a guard owner; only `dead` lets a guard be reclaimed.
 * - Other hostname or PID namespace: unknown.
 * - Other boot id: dead only on the same machine id (a reboot), else unknown (another host with this hostname).
 * - No such PID: dead. A live PID with other start ticks: dead (reused), unless `/proc` is foreign: unknown.
 * Older records without these fields fall back to the PID alone.
 */
export function ownerLiveness(owner: OwnerIdentity & { readonly pid: number }, self: LocalIdentity, probe: ProcessProbe): Liveness {
  const { pid } = owner
  if (!Number.isSafeInteger(pid) || pid <= 0) return 'unknown'
  if (owner.hostname !== undefined && owner.hostname !== self.hostname) return 'unknown'
  if (owner.pidNamespace !== undefined && owner.pidNamespace !== self.pidNamespace) return 'unknown'
  const sameBoot = owner.bootId === undefined || self.bootId === undefined || owner.bootId === self.bootId
  if (!sameBoot) return owner.machineId !== undefined && owner.machineId === self.machineId ? 'dead' : 'unknown'
  const exists = probe.exists(pid)
  if (exists !== 'yes') return exists === 'no' ? 'dead' : 'unknown'
  if (owner.processStart === undefined || owner.bootId === undefined) return 'alive'
  if (!self.procTrusted) return 'unknown'
  const live = probe.startTicks(pid)
  return live !== undefined && live !== owner.processStart ? 'dead' : 'alive'
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code
}

export interface WriteOwner extends OwnerIdentity {
  readonly pid: number
  readonly startedAt: string
  readonly token: string
}

export interface WriteLease {
  readonly resources: readonly string[]
  readonly owner: WriteOwner
}

export interface WriteControl {
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
  readonly pollIntervalMs?: number
  readonly onWait?: (resource: string) => void
}

export class WriteResourceError extends Error {
  readonly code = 'LOCK_CONTENDED'
  readonly resources: readonly string[]

  constructor(resources: readonly string[], reason: string) {
    super(`${reason}: ${resources.join(', ')}`)
    this.name = 'WriteResourceError'
    this.resources = resources
  }
}

const heldResources = new Set<string>()
const activeLeases = new WeakMap<WriteLease, { resources: readonly string[]; owner: WriteOwner; record: string }>()

/** Validate a caller-held lease without reacquiring its non-reentrant guards. */
export async function assertWriteLease(lease: WriteLease, resources: readonly string[]): Promise<void> {
  const active = activeLeases.get(lease)
  const canonical = await Promise.all(resources.map(canonicalWriteResource))
  if (!active || JSON.stringify(lease.owner) !== active.record
    || canonical.some(resource => !active.resources.includes(resource) || !heldResources.has(resource))) {
    throw new WriteResourceError(canonical, 'Write lease is inactive or does not cover required resources')
  }
  for (const resource of canonical) {
    const guard = writeResourceGuardPath(resource)
    try {
      const names = await fs.readdir(guard)
      if (names.length !== 1 || names[0] !== ownerFilename(active.owner)
        || await fs.readFile(path.join(guard, ownerFilename(active.owner)), 'utf8') !== active.record) {
        throw new WriteResourceError(canonical, 'Write lease ownership changed')
      }
    } catch (cause) {
      if (cause instanceof WriteResourceError) throw cause
      throw new WriteResourceError(canonical, 'Write lease guard is unavailable')
    }
  }
}

/** Resolve existing symlinks, including ancestors of a not-yet-created resource. */
export async function canonicalWriteResource(resource: string): Promise<string> {
  return resolveCanonicalResource(resource, new Set())
}

async function resolveCanonicalResource(resource: string, links: Set<string>): Promise<string> {
  let candidate = path.resolve(resource)
  const missing: string[] = []
  for (;;) {
    try {
      return path.join(await fs.realpath(candidate), ...missing.reverse())
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error
      try {
        const link = await fs.readlink(candidate)
        if (links.has(candidate) || links.size >= 40) throw new Error(`Circular write resource symlink: ${candidate}`)
        links.add(candidate)
        return resolveCanonicalResource(path.resolve(path.dirname(candidate), link, ...missing.reverse()), links)
      } catch (linkError) {
        if (!['ENOENT', 'EINVAL'].some(code => hasCode(linkError, code))) throw linkError
      }
      const parent = path.dirname(candidate)
      if (parent === candidate) throw error
      missing.push(path.basename(candidate))
      candidate = parent
    }
  }
}

/** Resolves each distinct path once for one planning pass (many groups share an output file). */
export function canonicalResourceCache(): (resource: string) => Promise<string> {
  const resolved = new Map<string, Promise<string>>()
  return resource => {
    let canonical = resolved.get(resource)
    if (canonical === undefined) {
      canonical = canonicalWriteResource(resource)
      resolved.set(resource, canonical)
    }
    return canonical
  }
}

export function writeResourceGuardPath(canonicalResource: string): string {
  return `${canonicalResource}.lexaflow-write`
}

function ownerFilename(owner: WriteOwner): string {
  return `${owner.pid}-${owner.token}.owner`
}

function ownerIdentity(): OwnerIdentity {
  const { procTrusted: _trusted, ...identity } = localIdentity()
  return identity
}

/** Liveness of a guard owner on this machine; see {@link ownerLiveness}. */
export function writeOwnerLiveness(owner: Pick<WriteOwner, 'pid'> & Partial<WriteOwner>): Liveness {
  return ownerLiveness(owner, localIdentity(), systemProbe)
}

const OwnerRecordSchema = z.object({
  pid: z.number(), token: z.string(), startedAt: z.string(),
  hostname: z.string().optional(), machineId: z.string().optional(), bootId: z.string().optional(), pidNamespace: z.string().optional(), processStart: z.string().optional(),
})

async function removeEmptyDirectory(directory: string): Promise<void> {
  try {
    await fs.rmdir(directory)
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].some(code => hasCode(error, code))) throw error
  }
}

async function reclaimDeadOwners(guard: string): Promise<void> {
  let names: string[]
  try {
    names = await fs.readdir(guard)
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return
    throw error
  }
  for (const name of names) {
    const match = /^([1-9]\d*)-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.owner$/.exec(name)
    if (!match) continue
    const pid = Number(match[1])
    if (!Number.isSafeInteger(pid)) continue
    let owner: z.infer<typeof OwnerRecordSchema>
    try {
      const record = OwnerRecordSchema.safeParse(JSON.parse(await fs.readFile(path.join(guard, name), 'utf8')))
      if (!record.success || record.data.pid !== pid || record.data.token !== match[2]) continue
      owner = record.data
    } catch (error) {
      if (error instanceof SyntaxError || hasCode(error, 'ENOENT')) continue
      throw error
    }
    if (writeOwnerLiveness(owner) !== 'dead') continue
    // Nonce-specific names remain safe if another reclaimer already reused the directory.
    try {
      await fs.unlink(path.join(guard, name))
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error
    }
  }
  await removeEmptyDirectory(guard)
}

async function releaseGuard(guard: string, filename: string, record: string): Promise<void> {
  const ownerPath = path.join(guard, filename)
  try {
    if (await fs.readFile(ownerPath, 'utf8') !== record) return
    await fs.unlink(ownerPath)
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error
  }
  await removeEmptyDirectory(guard)
}

async function waitForRetry(resource: string, resources: readonly string[], deadline: number, control: WriteControl): Promise<void> {
  control.onWait?.(resource)
  if (control.signal?.aborted) throw new WriteResourceError(resources, 'Write acquisition cancelled')
  const remaining = deadline - performance.now()
  if (remaining <= 0) throw new WriteResourceError(resources, 'Timed out waiting for write resources')
  await new Promise<void>((resolve, reject) => {
    const signal = control.signal
    const finish = () => {
      signal?.removeEventListener('abort', abort)
      resolve()
    }
    const timer = setTimeout(finish, Math.min(control.pollIntervalMs ?? 25, remaining))
    const abort = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      reject(new WriteResourceError(resources, 'Write acquisition cancelled'))
    }
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
  })
}

/** Cooperating local writers only; no NFS or power-loss durability guarantee. */
export async function withWriteResources<T>(
  resources: readonly string[],
  operation: (lease: WriteLease) => Promise<T>,
  control: WriteControl = {},
): Promise<T> {
  const timeoutMs = control.timeoutMs ?? 10_000
  const pollIntervalMs = control.pollIntervalMs ?? 25
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || !Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
    throw new RangeError('Write timeout must be nonnegative and poll interval positive, in milliseconds')
  }
  const deadline = performance.now() + timeoutMs
  const canonical = [...new Set(await Promise.all(resources.map(canonicalWriteResource)))].sort()
  const owner: WriteOwner = { pid: process.pid, startedAt: new Date().toISOString(), token: randomUUID(), ...ownerIdentity() }
  const filename = ownerFilename(owner)
  const record = JSON.stringify(owner)
  const releases: (() => Promise<void>)[] = []
  async function releaseAll(): Promise<void> {
    const cleanup = await Promise.allSettled(releases.reverse().map(release => release()))
    const failure = cleanup.find(result => result.status === 'rejected')
    if (failure?.status === 'rejected') throw failure.reason
  }
  let result: T
  try {
    for (const resource of canonical) {
      if (control.signal?.aborted) throw new WriteResourceError(canonical, 'Write acquisition cancelled')
      while (heldResources.has(resource)) await waitForRetry(resource, canonical, deadline, control)
      heldResources.add(resource)
      releases.push(async () => { heldResources.delete(resource) })
      const guard = writeResourceGuardPath(resource)
      await fs.mkdir(path.dirname(guard), { recursive: true })
      const staging = `${guard}.${owner.token}.stage`
      await fs.mkdir(staging)
      try {
        await fs.writeFile(path.join(staging, filename), record, { flag: 'wx' })
        for (;;) {
          if (control.signal?.aborted) throw new WriteResourceError(canonical, 'Write acquisition cancelled')
          try {
            // A published directory is always nonempty, so rename cannot replace a live guard.
            await fs.rename(staging, guard)
            releases.push(() => releaseGuard(guard, filename, record))
            break
          } catch (error) {
            if (!hasCode(error, 'EEXIST') && !hasCode(error, 'ENOTEMPTY')) throw error
          }
          await reclaimDeadOwners(guard)
          await waitForRetry(resource, canonical, deadline, control)
        }
      } finally {
        await fs.rm(staging, { recursive: true, force: true })
      }
    }
    if (control.signal?.aborted) throw new WriteResourceError(canonical, 'Write acquisition cancelled')
    const lease: WriteLease = { resources: canonical, owner }
    activeLeases.set(lease, { resources: [...canonical], owner: { ...owner }, record })
    try { result = await operation(lease) }
    finally { activeLeases.delete(lease) }
  } catch (error) {
    // A release failure wins over the original error
    await releaseAll()
    throw error
  }
  await releaseAll()
  return result
}
