import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { executionShutdownDeadline, waitForExecution, type ExecutionControlOptions } from '../../../core/execution-control.js'
import { installHint } from '../../../utils/package-manager.js'
import { AgentError, isModuleNotFound } from './errors.js'

const NETWORK_ENV = [
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
  'https_proxy',
  'http_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
] as const

/** Base child env: PATH, HOME, LANG, proxy/CA settings and the given non-secret names. Never API keys. */
export function baseAgentEnv(source: NodeJS.ProcessEnv, names: readonly string[]): Record<string, string> {
  const env: Record<string, string> = {}
  for (const name of ['PATH', 'HOME', ...names, ...NETWORK_ENV]) {
    const value = source[name]
    if (value !== undefined) env[name] = value
  }
  env.LANG = source.LANG ?? 'C.UTF-8'
  return env
}

export type WorkingDirectoryHook = (cwd: string) => void | Promise<void>

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function sdkMissingError(provider: string, sdkPackage: string, cause?: unknown): AgentError {
  return new AgentError(
    'sdk-missing',
    `AI_SDK_MISSING: provider "${provider}" needs ${sdkPackage}. Install it: ${installHint(sdkPackage)}`,
    { cause },
  )
}

/** Imports the SDK once; a missing package becomes `AI_SDK_MISSING`, other failures allow a retry. */
export function sdkLoader<T>(sdkPackage: string, provider: string, importer: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | undefined
  return () => {
    pending ??= importer().catch((error: unknown) => {
      pending = undefined
      if (isModuleNotFound(error, sdkPackage)) {
        throw sdkMissingError(provider, sdkPackage, error)
      }
      throw error
    })
    return pending
  }
}

export async function withTempDir<T>(
  prefix: string,
  run: (cwd: string) => Promise<T>,
  beforeCleanup?: WorkingDirectoryHook,
  control: ExecutionControlOptions = {},
): Promise<T> {
  const cwd = await mkdtemp(join(tmpdir(), prefix))
  let failed = false
  let failure: unknown
  try {
    return await run(cwd)
  } catch (error) {
    failed = true
    failure = error
    throw error
  } finally {
    const deadlineAt = executionShutdownDeadline(control)
    try {
      try {
        await waitForExecution(Promise.resolve(beforeCleanup?.(cwd)), { deadlineAt })
      } finally {
        await waitForExecution(rm(cwd, { recursive: true, force: true }), { deadlineAt })
      }
    } catch (error) {
      if (failed) throw failure
      throw error
    }
  }
}
