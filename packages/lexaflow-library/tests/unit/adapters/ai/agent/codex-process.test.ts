import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createConnection, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { createExecutionControl } from '../../../../../src/core/execution-control.js'
import { createCodexProcess } from '../../../../../src/adapters/ai/agent/codex-process.js'
import * as owned from '../../../../../src/adapters/ai/agent/owned-process.js'

it.skipIf(process.platform === 'win32')('closes Codex IPC while native shutdown is pending and propagates its failure', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'lexaflow-codex-ipc-'))
  const control = createExecutionControl({})
  const native = Promise.withResolvers<void>()
  const mock = vi.spyOn(owned, 'createOwnedProcesses').mockReturnValue({ spawn: vi.fn(), close: () => native.promise })
  let socket: Socket | undefined
  try {
    const bridge = await createCodexProcess(cwd, control, { executable: process.execPath, nodeScript: false, env: {} })
    const path = join(cwd, 'codex.sock')
    socket = createConnection(path)
    await once(socket, 'connect')
    const disconnected = once(socket, 'close')
    const closed = bridge.close()
    const error = new Error('Native cleanup failed')
    const failure = expect(closed).rejects.toBe(error)
    try {
      expect(bridge.close()).toBe(closed)
      expect(existsSync(path)).toBe(false)
      await disconnected
    } finally { native.reject(error); await failure }
  } finally {
    socket?.destroy()
    mock.mockRestore()
    control.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})
