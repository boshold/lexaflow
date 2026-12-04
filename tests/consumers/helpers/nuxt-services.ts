import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { lstat, realpath, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { nuxtWorkspace } from './nuxt.ts'
import { consumerEnvironment, redactDiagnostic, workRoot } from './process.ts'

export async function withServiceCleanup(operation: () => Promise<void>, cleanup: Array<() => Promise<void>>, label: string): Promise<void> {
  const errors: unknown[] = []
  try { await operation() } catch (error) { errors.push(error) }
  for (const clean of cleanup) { try { await clean() } catch (error) { errors.push(error) } }
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1) throw new AggregateError(errors, `${label}: ${errors.map(error => redactDiagnostic(error instanceof Error ? error.message : 'Unknown failure')).join('; ')}`)
}
export function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true }
  catch (error) { if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return false; throw error }
}

export async function poll<T>(read: () => Promise<T | undefined>, label: string, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (true) {
    const value = await read()
    if (value !== undefined) return value
    assert.ok(Date.now() < deadline, `Timed out waiting for ${label}`)
    await new Promise<void>(resolveTick => setTimeout(resolveTick, 50))
  }
}

export async function validateRuntime(runtime: string): Promise<void> {
  assert.equal(await realpath(runtime), resolve(runtime))
  assert.match(runtime, /^\/tmp\/lf-nuxt-[^/]+$/)
  const info = await lstat(runtime)
  assert.ok(info.isDirectory() && !info.isSymbolicLink())
  assert.equal(info.mode & 0o777, 0o700)
  assert.equal(info.uid, process.getuid?.())
}

const services = new Map<string, { child: ChildProcess; closed: Promise<void>; logs: () => string }>()
export const devUrl = 'http://127.0.0.1:49171'
export const ssrUrl = 'http://127.0.0.1:49172'

async function startService(name: string, url: string, args: string[]) {
  assert.ok(!services.has(name), `${name} is already running`)
  const port = new URL(url).port
  const env = await consumerEnvironment(nuxtWorkspace)
  const child = spawn(process.execPath, args, {
    cwd: nuxtWorkspace,
    env: { ...env, HOST: '127.0.0.1', PORT: port, LEXAFLOW_TEST_LOOPBACK_PORTS: '49171,49172,24678' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  let failure: Error | undefined
  const append = (chunk: Buffer): void => { output = (output + chunk.toString()).slice(-200_000) }
  child.stdout.on('data', append)
  child.stderr.on('data', append)
  child.on('error', error => { failure = error })
  const closed = new Promise<void>(resolveClosed => { child.once('close', () => resolveClosed()) })
  services.set(name, { child, closed, logs: () => output })
  await poll(async () => {
    if (failure !== undefined || child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`${name} exited before readiness: ${redactDiagnostic(output)}`, { cause: failure })
    }
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1000) })
      await response.arrayBuffer()
      return response.ok ? true : undefined
    } catch { return undefined }
  }, `${name} HTTP readiness`, 90_000)
  assert.ok(child.pid)
  return { url, pid: child.pid }
}

async function stopService(name: string, url: string): Promise<void> {
  const service = services.get(name)
  if (service === undefined) return
  service.child.kill('SIGTERM')
  const force = setTimeout(() => service.child.kill('SIGKILL'), 10_000)
  try {
    await service.closed
  } finally {
    clearTimeout(force)
    services.delete(name)
    await writeFile(join(workRoot, `nuxt-${name}-service.log`), redactDiagnostic(service.logs()), { mode: 0o600 })
  }
  await poll(async () => {
    try { await fetch(url, { signal: AbortSignal.timeout(500) }); return undefined }
    catch { return true }
  }, `${name} port closure`)
}

export async function startNuxtDev() {
  const require = createRequire(join(nuxtWorkspace, 'package.json'))
  const cli = join(dirname(require.resolve('nuxt/package.json')), 'bin/nuxt.mjs')
  return await startService('dev', devUrl, [cli, 'dev', '--no-fork', '--host', '127.0.0.1', '--port', '49171'])
}

export async function stopNuxtDev() { await stopService('dev', devUrl) }
export async function startNuxtSSR() { return await startService('ssr', ssrUrl, ['.output/server/index.mjs']) }
export async function stopNuxtSSR() { await stopService('ssr', ssrUrl) }
export async function nuxtDevLogs(): Promise<string> { return services.get('dev')?.logs() ?? '' }
