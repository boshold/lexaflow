import { randomUUID } from 'node:crypto'
import { promises as fs, readFileSync, readlinkSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { withWriteResources, writeOwnerLiveness, writeResourceGuardPath } from '../../src/lock/coordinator.js'

let root: string
beforeEach(async () => { root = await fs.mkdtemp(path.join(tmpdir(), 'lexaflow-guard-')) })
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }) })
const linux = process.platform === 'linux'
const machineId = linux ? (() => { try { return readFileSync('/etc/machine-id', 'utf8').trim() } catch { return undefined } })() : undefined
const local = () => ({
  hostname: hostname(),
  ...(machineId ? { machineId } : {}),
  bootId: readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(),
  pidNamespace: readlinkSync('/proc/self/ns/pid'),
})
async function guardWith(resource: string, owner: Record<string, unknown> & { pid: number; token: string }) {
  const guard = writeResourceGuardPath(resource)
  await fs.mkdir(guard)
  const filename = `${owner.pid}-${owner.token}.owner`
  await fs.writeFile(path.join(guard, filename), JSON.stringify(owner))
  return filename
}

describe('write guard liveness', () => {
  it.runIf(linux)('records host, boot, PID namespace and start ticks of the owner', async () => {
    const resource = path.join(root, 'a')
    const owner = await withWriteResources([resource], async lease => lease.owner)
    expect(owner).toMatchObject({ pid: process.pid, ...local(), processStart: expect.stringMatching(/^\d+$/) })
    expect(writeOwnerLiveness(owner)).toBe('alive')
  })

  it.runIf(linux)('reclaims a guard whose live PID belongs to a newer process (reused PID)', async () => {
    const resource = path.join(root, 'a')
    await guardWith(resource, { pid: process.pid, token: randomUUID(), startedAt: new Date().toISOString(), ...local(), processStart: '1' })
    await expect(withWriteResources([resource], async () => 'reclaimed', { timeoutMs: 2000 })).resolves.toBe('reclaimed')
  })

  it.runIf(linux && machineId !== undefined)('reclaims a guard from an earlier boot of this host', async () => {
    const resource = path.join(root, 'a')
    await guardWith(resource, { pid: process.pid, token: randomUUID(), startedAt: new Date().toISOString(), ...local(), bootId: randomUUID() })
    await expect(withWriteResources([resource], async () => 'reclaimed', { timeoutMs: 2000 })).resolves.toBe('reclaimed')
  })

  it.runIf(linux)('never reclaims a guard of another boot without the same machine id (same hostname on another host)', async () => {
    const resource = path.join(root, 'a')
    const filename = await guardWith(resource, { pid: process.pid, token: randomUUID(), startedAt: new Date().toISOString(), ...local(), bootId: randomUUID(), machineId: 'other' })
    await expect(withWriteResources([resource], async () => {}, { timeoutMs: 0 })).rejects.toMatchObject({ code: 'LOCK_CONTENDED' })
    expect(await fs.readdir(writeResourceGuardPath(resource))).toEqual([filename])
  })

  it('never reclaims a guard written on another host or PID namespace, even when the PID is absent here', async () => {
    const resource = path.join(root, 'a')
    const absent = 2 ** 22 + 12345
    for (const foreign of [{ hostname: `${hostname()}-other` }, { hostname: hostname(), pidNamespace: 'pid:[1]' }]) {
      const filename = await guardWith(resource, { pid: absent, token: randomUUID(), startedAt: new Date().toISOString(), ...foreign })
      await expect(withWriteResources([resource], async () => {}, { timeoutMs: 0 })).rejects.toMatchObject({ code: 'LOCK_CONTENDED' })
      expect(await fs.readdir(writeResourceGuardPath(resource))).toEqual([filename])
      await fs.rm(writeResourceGuardPath(resource), { recursive: true })
    }
  })

  it('keeps reading old guard files: PID-only liveness', async () => {
    const resource = path.join(root, 'a')
    await guardWith(resource, { pid: 2 ** 22 + 12345, token: randomUUID(), startedAt: new Date().toISOString() })
    await expect(withWriteResources([resource], async () => 'reclaimed', { timeoutMs: 2000 })).resolves.toBe('reclaimed')
    expect(writeOwnerLiveness({ pid: process.pid, startedAt: '1970-01-01T00:00:00Z', token: randomUUID() })).toBe('alive')
  })
})
