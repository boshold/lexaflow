import { once } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { AgentError } from '../../../../../src/adapters/ai/agent/errors.js'
import { createOwnedProcesses } from '../../../../../src/adapters/ai/agent/owned-process.js'
import { createExecutionControl } from '../../../../../src/core/execution-control.js'

describe.skipIf(process.platform === 'win32')('owned subscription processes', () => {
  it('shares repeated shutdown and awaits a SIGTERM-resistant owned process', async () => {
    const control = createExecutionControl({ shutdownTimeoutMs: 200 })
    const owner = createOwnedProcesses(control)
    const child = owner.spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{});process.stdout.write('ready');setInterval(()=>{},1000)"], Object.freeze({ env: Object.freeze({}) }))
    try {
      await once(child.stdout, 'data')
      const first = owner.close()
      expect(owner.close()).toBe(first)
      await first
      expect(child.pid).toBeDefined()
      if (child.pid === undefined) throw new Error('Owned process did not start')
      expect(() => process.kill(child.pid ?? 0, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
      expect(() => owner.spawn(process.execPath, ['-e', ''], {})).toThrow('ownership has closed')
    } finally {
      await owner.close()
      control.dispose()
    }
  })

  it('rejects spawning after an earlier cancellation without creating a process', async () => {
    const caller = new AbortController()
    caller.abort()
    const control = createExecutionControl({ signal: caller.signal })
    const owner = createOwnedProcesses(control)
    try {
      expect(() => owner.spawn(process.execPath, ['-e', ''], {})).toThrow(expect.objectContaining({ code: 'CANCELLED' }))
      await owner.close()
    } finally { control.dispose() }
  })

  it('keeps a failing SIGKILL inside the shutdown timer from becoming an uncaught exception', async () => {
    const control = createExecutionControl({ shutdownTimeoutMs: 200 })
    const owner = createOwnedProcesses(control)
    const child = owner.spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{});process.stdout.write('ready');setInterval(()=>{},1000)"], {})
    const kill = process.kill.bind(process)
    const spy = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal === 'SIGKILL') throw Object.assign(new Error('not permitted'), { code: 'EPERM' })
      return kill(pid, signal)
    })
    try {
      await once(child.stdout, 'data')
      await expect(owner.close()).rejects.toThrow()
    } finally {
      spy.mockRestore()
      if (child.pid !== undefined) kill(-child.pid, 'SIGKILL')
      control.dispose()
    }
  })
})

describe('owned subscription processes on Windows', () => {
  it('refuses to spawn with a non-retryable error', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { value: 'win32' })
    const control = createExecutionControl()
    try {
      const owner = createOwnedProcesses(control)
      expect(() => owner.spawn(process.execPath, ['-e', ''], {})).toThrow(expect.objectContaining({ kind: 'unsupported' }))
      expect(() => owner.spawn(process.execPath, ['-e', ''], {})).toThrow(AgentError)
    } finally {
      if (platform) Object.defineProperty(process, 'platform', platform)
      control.dispose()
    }
  })
})
