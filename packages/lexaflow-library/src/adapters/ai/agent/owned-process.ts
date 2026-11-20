import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { executionShutdownDeadline, type ExecutionControl } from '../../../core/execution-control.js'
import { AgentError } from './errors.js'

export interface OwnedSpawnOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
}

export function createOwnedProcesses(control: ExecutionControl) {
  const children = new Map<ChildProcessWithoutNullStreams, Promise<void>>()
  let closing: Promise<void> | undefined
  let deadlineAt: number | undefined
  const signalChild = (child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals) => {
    if (child.pid === undefined) return
    try { process.kill(-child.pid, signal) }
    catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ESRCH') throw error
    }
  }
  const close = (): Promise<void> => {
    closing ??= (async () => {
      deadlineAt ??= executionShutdownDeadline(control)
      const deadline = deadlineAt
      const active = [...children]
      for (const [child] of active) signalChild(child, 'SIGTERM')
      const timers = active.map(([child]) => setTimeout(() => {
        // A throw here would be uncaught; the shutdown deadline still reports a child that did not exit
        try { signalChild(child, 'SIGKILL') }
        catch { /* reported by the deadline */ }
      }, Math.max(0, Math.floor((deadline - Date.now()) / 2))))
      let timeout: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          Promise.all(active.map(([, exited]) => exited)),
          new Promise<never>((_, reject) => {
            timeout = setTimeout(() => reject(new AgentError('transient', 'Subscription process did not exit within shutdown deadline')), Math.max(0, deadline - Date.now()))
          }),
        ])
        for (const [child] of active) signalChild(child, 'SIGKILL')
      } finally {
        if (timeout !== undefined) clearTimeout(timeout)
        for (const timer of timers) clearTimeout(timer)
        control.signal.removeEventListener('abort', onAbort)
        children.clear()
      }
    })()
    return closing
  }
  const onAbort = () => { void close().catch(() => {}) }
  control.signal.addEventListener('abort', onAbort, { once: true })
  return {
    spawn(command: string, args: readonly string[], options: OwnedSpawnOptions): ChildProcessWithoutNullStreams {
      control.throwIfStopped()
      if (closing !== undefined) throw new AgentError('transient', 'Subscription process ownership has closed')
      if (process.platform === 'win32') throw new AgentError('unsupported', 'Subscription providers are not supported on Windows: process isolation requires POSIX process groups')
      const child = spawn(command, [...args], { ...options, detached: true, stdio: ['pipe', 'pipe', 'pipe'] })
      const exited = new Promise<void>(resolve => {
        child.once('error', () => {})
        child.once('close', () => resolve())
      })
      children.set(child, exited)
      return child
    },
    close,
  }
}
