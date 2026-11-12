import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
): Promise<T> {
  const cwd = await mkdtemp(join(tmpdir(), prefix))
  try {
    return await run(cwd)
  } finally {
    try {
      await beforeCleanup?.(cwd)
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  }
}
