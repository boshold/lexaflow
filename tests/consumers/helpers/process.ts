import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { lstat, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { delimiter, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const repositoryRoot = fileURLToPath(new URL('../../../', import.meta.url))
export const consumersRoot = join(repositoryRoot, 'tests/consumers')
export const workRoot = join(consumersRoot, '.work')

export function redactDiagnostic(value: string): string {
  return value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\bBearer\s+[^\s"']+/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]+|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/g, '[redacted]')
    .replace(/((?:["']?)(?:api[-_]?key|(?:access|refresh|auth)[-_]?token|token|password|secret|account[-_]?id|email)["']?\s*[=:]\s*)("(?:\\[\s\S]|[^"\\])*"?|'(?:\\[\s\S]|[^'\\])*'?|[^\s,;]+)/gi, '$1[redacted]')
}

export interface ProcessResult { code: number; stdout: string; stderr: string }
export interface ProcessOptions {
  cwd: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  maxOutputBytes?: number
  logFile?: string
  signal?: AbortSignal
}

export async function runProcess(command: string, args: string[], options: ProcessOptions): Promise<ProcessResult> {
  options.signal?.throwIfAborted()
  return await new Promise((resolveResult, reject) => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    const limit = options.maxOutputBytes ?? 2_000_000
    let bytes = 0
    let failure: Error | undefined
    let escalation: NodeJS.Timeout | undefined
    const stop = (error: Error): void => {
      failure ??= error
      const signal = (name: NodeJS.Signals): void => {
        try { if (child.pid !== undefined) process.kill(process.platform === 'win32' ? child.pid : -child.pid, name) }
        catch (cause) { if (!(cause instanceof Error && 'code' in cause && cause.code === 'ESRCH')) failure ??= new Error('Consumer process cleanup failed', { cause }) }
      }
      signal('SIGTERM')
      escalation ??= setTimeout(() => signal('SIGKILL'), 200)
    }
    const abort = (): void => stop(new Error('Consumer process interrupted', { cause: options.signal?.reason }))
    options.signal?.addEventListener('abort', abort, { once: true })
    if (options.signal?.aborted) abort()
    const timer = setTimeout(() => stop(new Error(`Consumer process exceeded ${options.timeoutMs ?? 60_000}ms`)), options.timeoutMs ?? 60_000)
    const collect = (chunks: Buffer[]) => (chunk: Buffer): void => {
      const available = limit - bytes
      if (available > 0) chunks.push(chunk.subarray(0, available))
      bytes += chunk.length
      if (bytes > limit && failure === undefined) stop(new Error('Consumer process output limit exceeded'))
    }
    child.stdout.on('data', collect(stdout))
    child.stderr.on('data', collect(stderr))
    child.once('error', error => { failure = new Error('Consumer process could not start', { cause: error }) })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', abort)
      const drain = async (): Promise<void> => {
        if (process.platform === 'win32' || child.pid === undefined) return
        const pid = child.pid
        const alive = (): boolean => {
          try { process.kill(-pid, 0); return true }
          catch (error) { if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return false; throw error }
        }
        const terminateAt = Date.now() + 200
        const deadlineAt = terminateAt + 800
        let killed = false
        while (alive()) {
          if (!killed && Date.now() >= terminateAt) {
            try { process.kill(-pid, 'SIGKILL') }
            catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error }
            killed = true
          }
          if (Date.now() >= deadlineAt) throw new Error('Consumer process descendants did not exit')
          await new Promise<void>(resolveTick => setTimeout(resolveTick, 10))
        }
      }
      void drain().catch(error => { failure ??= error instanceof Error ? error : new Error('Consumer cleanup failed') }).then(async () => {
        if (escalation !== undefined) clearTimeout(escalation)
        const result = { code: code ?? 1, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') }
        if (options.logFile !== undefined) {
          const status = failure?.message ?? (signal ? `Consumer process terminated by ${signal}` : `Consumer process exited with code ${result.code}`)
          await writeFile(options.logFile, `${redactDiagnostic(result.stdout)}\n${redactDiagnostic(result.stderr)}\n${redactDiagnostic(status)}\n`, { mode: 0o600 })
        }
        if (failure !== undefined) throw failure
        return result
      }).then(resolveResult, reject)
    })
  })
}

export async function consumerEnvironment(workspace: string): Promise<NodeJS.ProcessEnv> {
  const home = join(workspace, '.home')
  const bin = join(workspace, '.bin')
  await mkdir(home, { recursive: true })
  await mkdir(bin, { recursive: true })
  try { await symlink(process.execPath, join(bin, 'node')) }
  catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
    const launcher = join(bin, 'node')
    assert.ok((await lstat(launcher)).isSymbolicLink(), 'Consumer Node launcher must be an owned symlink')
    if (await realpath(launcher) !== await realpath(process.execPath)) {
      await rm(launcher)
      await symlink(process.execPath, launcher)
    }
  }
  return {
    PATH: [bin, join(workspace, 'node_modules/.bin')].join(delimiter),
    HOME: home,
    CODEX_HOME: join(home, '.codex'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    LANG: 'C.UTF-8',
    NO_COLOR: '1',
    CI: 'true',
    NUXT_TELEMETRY_DISABLED: '1',
    LEXAFLOW_CONSUMER_ROOT: resolve(workspace),
    NODE_OPTIONS: `--import=${join(repositoryRoot, 'tests/setup/offline.mjs')} --import=${join(workspace, 'isolation.mjs')}`,
  }
}

export function setupEnvironment(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: join(workRoot, 'setup-home'),
    LANG: 'C.UTF-8',
    NO_COLOR: '1',
    CI: 'true',
    NUXT_TELEMETRY_DISABLED: '1',
    COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
  }
}
