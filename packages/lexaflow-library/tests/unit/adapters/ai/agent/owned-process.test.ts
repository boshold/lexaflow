import { once } from 'node:events'
import { describe, expect, it } from 'vitest'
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
})
