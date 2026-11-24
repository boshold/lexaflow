import { afterEach, describe, expect, it, vi } from 'vitest'

const files = vi.hoisted(() => new Map<string, string>())
vi.mock('node:fs', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs')>(),
  readFileSync(file: string, encoding?: string) {
    if (encoding !== 'utf8') throw new Error('Expected UTF-8 text')
    const content = files.get(file)
    if (content === undefined) throw new Error('unavailable')
    return content
  },
  readlinkSync(file: string) {
    const link = files.get(file)
    if (!link) throw new Error('unavailable')
    return link
  },
}))

afterEach(() => { files.clear(); vi.resetModules(); vi.restoreAllMocks() })

function stat(pid: number, ticks: string) {
  const fields = ['S', ...Array<string>(18).fill('0'), ticks, '9001']
  return `${pid} (worker (main) name)) ${fields.join(' ')}\n`
}

describe('process identity evidence', () => {
  it.each(['', '-1', '12x', 'x12', '0.1'])('refuses malformed start tick field %j', async ticks => {
    const { systemProbe } = await import('../../../src/lock/coordinator.js')
    files.set('/proc/5/stat', stat(5, ticks))
    expect(systemProbe.startTicks(5)).toBeUndefined()
    expect(systemProbe.startTicks(6)).toBeUndefined()
  })

  it.runIf(process.platform === 'linux')('reads trimmed identities and exact start ticks despite spaces and parentheses in comm', async () => {
    const { localIdentity, systemProbe } = await import('../../../src/lock/coordinator.js')
    files.set('/proc/self/stat', stat(process.pid, '0203040506'))
    files.set('/proc/5/stat', stat(5, '91234567890'))
    files.set('/proc/sys/kernel/random/boot_id', '  boot-id\n')
    files.set('/etc/machine-id', 'machine-id\n')
    files.set('/proc/self/ns/pid', 'pid:[123]')
    expect(systemProbe.startTicks(5)).toBe('91234567890')
    expect(localIdentity()).toMatchObject({ procTrusted: true, processStart: '0203040506', bootId: 'boot-id', machineId: 'machine-id', pidNamespace: 'pid:[123]' })
    files.clear()
    expect(localIdentity().processStart).toBe('0203040506')
  })

  it.runIf(process.platform === 'linux')('omits unreadable identity fields and never trusts a different PID namespace', async () => {
    const { localIdentity } = await import('../../../src/lock/coordinator.js')
    files.set('/proc/self/stat', stat(process.pid + 1, '200'))
    files.set('/etc/machine-id', '  \n')
    files.set('/proc/self/ns/pid', 'pid:[foreign]')
    expect(localIdentity()).toStrictEqual({ hostname: expect.any(String), procTrusted: false })
  })
})

it('reports only a missing process as dead and probes without sending a signal', async () => {
  const { systemProbe } = await import('../../../src/lock/coordinator.js')
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true)
  expect(systemProbe.exists(42)).toBe('yes')
  expect(kill).toHaveBeenCalledWith(42, 0)
  kill.mockImplementationOnce(() => { throw Object.assign(new Error('missing'), { code: 'ESRCH' }) })
  expect(systemProbe.exists(42)).toBe('no')
  kill.mockImplementationOnce(() => { throw Object.assign(new Error('forbidden'), { code: 'EPERM' }) })
  expect(systemProbe.exists(42)).toBe('unknown')
})
