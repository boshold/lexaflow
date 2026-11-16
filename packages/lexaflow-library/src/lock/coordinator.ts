import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'

export interface WriteOwner {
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

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code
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

export function writeResourceGuardPath(canonicalResource: string): string {
  return `${canonicalResource}.lexaflow-write`
}

function ownerFilename(owner: WriteOwner): string {
  return `${owner.pid}-${owner.token}.owner`
}

export function writeOwnerLiveness(pid: number): 'alive' | 'dead' | 'unknown' {
  if (!Number.isSafeInteger(pid) || pid <= 0) return 'unknown'
  try {
    process.kill(pid, 0)
    return 'alive'
  } catch (error) {
    return hasCode(error, 'ESRCH') ? 'dead' : 'unknown'
  }
}

function isDead(pid: number): boolean {
  return writeOwnerLiveness(pid) === 'dead'
}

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
    try {
      const record: unknown = JSON.parse(await fs.readFile(path.join(guard, name), 'utf8'))
      if (typeof record !== 'object' || record === null
        || !('pid' in record) || record.pid !== pid
        || !('token' in record) || record.token !== match[2]
        || !('startedAt' in record) || typeof record.startedAt !== 'string') continue
    } catch (error) {
      if (error instanceof SyntaxError || hasCode(error, 'ENOENT')) continue
      throw error
    }
    if (!isDead(pid)) continue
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
  const owner: WriteOwner = { pid: process.pid, startedAt: new Date().toISOString(), token: randomUUID() }
  const filename = ownerFilename(owner)
  const record = JSON.stringify(owner)
  const releases: (() => Promise<void>)[] = []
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
    try { return await operation(lease) }
    finally { activeLeases.delete(lease) }
  } finally {
    const cleanup = await Promise.allSettled(releases.reverse().map(release => release()))
    const failure = cleanup.find(result => result.status === 'rejected')
    if (failure?.status === 'rejected') throw failure.reason
  }
}
