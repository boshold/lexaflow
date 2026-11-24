import { describe, expect, it } from 'vitest'
import { ownerLiveness, type LocalIdentity, type ProcessProbe } from '../../../src/lock/coordinator.js'

const self: LocalIdentity = { hostname: 'h', machineId: 'm', bootId: 'b', pidNamespace: 'pid:[1]', processStart: '1', procTrusted: true }
const probe = (exists: 'yes' | 'no' | 'unknown', ticks?: string): ProcessProbe => ({ exists: () => exists, startTicks: () => ticks })
const owner = { pid: 42, hostname: 'h', machineId: 'm', bootId: 'b', pidNamespace: 'pid:[1]', processStart: '100' }

describe('ownerLiveness', () => {
  it('reclaims only on proof', () => {
    expect(ownerLiveness(owner, self, probe('no'))).toBe('dead')
    expect(ownerLiveness(owner, self, probe('yes', '100'))).toBe('alive')
    expect(ownerLiveness(owner, self, probe('yes', '200'))).toBe('dead')
    expect(ownerLiveness(owner, self, probe('unknown'))).toBe('unknown')
  })

  it('treats another boot as a reboot only on the same machine id', () => {
    expect(ownerLiveness({ ...owner, bootId: 'old' }, self, probe('yes', '100'))).toBe('dead')
    expect(ownerLiveness({ ...owner, bootId: 'old', machineId: 'other' }, self, probe('no'))).toBe('unknown')
    const { machineId: _machine, ...withoutMachine } = owner
    expect(ownerLiveness({ ...withoutMachine, bootId: 'old' }, self, probe('no'))).toBe('unknown')
  })

  it('never trusts start ticks from a foreign /proc', () => {
    expect(ownerLiveness(owner, { ...self, procTrusted: false }, probe('yes', '200'))).toBe('unknown')
  })

  it('is unknown for another host or PID namespace and PID-only for old records', () => {
    expect(ownerLiveness({ ...owner, hostname: 'x' }, self, probe('no'))).toBe('unknown')
    expect(ownerLiveness({ ...owner, pidNamespace: 'pid:[2]' }, self, probe('no'))).toBe('unknown')
    expect(ownerLiveness({ pid: 42 }, self, probe('no'))).toBe('dead')
    expect(ownerLiveness({ pid: 42 }, self, probe('yes'))).toBe('alive')
  })
})

describe('identity evidence before probing local PIDs', () => {
  const neverProbe: ProcessProbe = {
    exists() { throw new Error('unexpected PID lookup') },
    startTicks() { throw new Error('unexpected process-start lookup') },
  }

  it.each([0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])('ignores invalid process id %s', pid => {
    expect(ownerLiveness({ ...owner, pid }, self, neverProbe)).toBe('unknown')
  })

  it('never reclaims a guard from another machine when the hostname matches', () => {
    const foreign = { ...owner, machineId: 'another-machine' }
    for (const bootId of [undefined, owner.bootId, 'earlier-boot']) {
      expect(ownerLiveness({ ...foreign, bootId }, self, neverProbe)).toBe('unknown')
    }
  })

  it('leaves the guard in place when a live process has no readable start ticks', () => {
    expect(ownerLiveness(owner, self, probe('yes'))).toBe('alive')
    expect(ownerLiveness({ ...owner, processStart: undefined }, self, probe('yes', '999'))).toBe('alive')
    expect(ownerLiveness({ ...owner, bootId: undefined }, self, probe('yes', '999'))).toBe('alive')
  })
})

it('distinguishes missing local boot and machine evidence from proven mismatches', () => {
  expect(ownerLiveness(owner, { ...self, machineId: undefined }, probe('no'))).toBe('dead')
  expect(ownerLiveness(owner, { ...self, bootId: undefined }, probe('yes', '100'))).toBe('alive')
  expect(ownerLiveness(owner, { ...self, machineId: undefined, bootId: 'other' }, probe('yes', '100'))).toBe('unknown')
  expect(ownerLiveness({ ...owner, machineId: undefined }, { ...self, machineId: undefined, bootId: 'other' }, probe('no'))).toBe('unknown')
})
