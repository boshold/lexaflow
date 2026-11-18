import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, appendFile, lstat, mkdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { delimiter, dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import { repositoryRoot, runProcess, setupEnvironment, workRoot } from './process.ts'

const Sessions = z.array(z.object({ id: z.string().min(1), backend: z.literal('shell'), configPath: z.string(), projectDir: z.string() }))
const Daemon = z.object({ running: z.literal(true), pid: z.number().int().positive() })
const Services = z.array(z.object({
  name: z.string(), state: z.string(), pid: z.number().int().positive().optional(),
  ports: z.array(z.number().int()).optional(), retryCount: z.number().optional(),
  lastError: z.string().optional(), startedAt: z.number().optional(), readySince: z.number().optional(),
  exitCode: z.number().int().nullable().optional(), exitSignal: z.string().nullable().optional(),
}))
export const TestRunnerBundleLauncher = join(repositoryRoot, 'tests/consumers/helpers/TestRunner-bundle.mjs')
const diagnosticFile = join(workRoot, 'nuxt-service-status.log')
const diagnosticSnapshots = new Map<string, string>()
const diagnosticTools = new Map<string, Promise<void>>()

function diagnosticText(value: string): string {
  return value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\bBearer\s+[^\s"']+/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]+|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/g, '[redacted]')
    .replace(/((?:["']?)(?:api[-_]?key|(?:access|refresh|auth)[-_]?token|token|password|secret|account[-_]?id|email)["']?\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[redacted]')
    .slice(0, 2048)
}

async function diagnostic(event: string, fields: Record<string, unknown>): Promise<void> {
  await mkdir(workRoot, { recursive: true })
  try { if ((await stat(diagnosticFile)).size >= 2_000_000) return }
  catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error }
  await appendFile(diagnosticFile, JSON.stringify({ at: new Date().toISOString(), event, ...fields }) + '\n')
}

async function executablePath(name: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  for (const directory of (env.PATH ?? '').split(delimiter).filter(Boolean)) {
    const candidate = join(directory, name)
    try { await access(candidate, constants.X_OK); return await realpath(candidate) }
    catch (error) { if (!(error instanceof Error && 'code' in error && ['ENOENT', 'ENOTDIR', 'EACCES'].includes(String(error.code)))) throw error }
  }
  return undefined
}

async function toolDiagnostics(env: NodeJS.ProcessEnv): Promise<void> {
  const runtime = env.XDG_RUNTIME_DIR
  assert.ok(runtime)
  let pending = diagnosticTools.get(runtime)
  if (pending === undefined) {
    pending = (async () => {
      for (const name of ['ps', 'ss', 'bash']) {
        const path = await executablePath(name, env)
        if (path === undefined) { await diagnostic('tool', { runtime, name, available: false }); continue }
        try {
          const result = await runProcess(path, ['--version'], { cwd: repositoryRoot, env, timeoutMs: 5000, maxOutputBytes: 16_000 })
          await diagnostic('tool', { runtime, name, available: true, path, hash: digest(await readFile(path)), code: result.code, version: diagnosticText(result.stdout + result.stderr).split('\n')[0] })
        } catch (error) { await diagnostic('tool', { runtime, name, available: true, path, error: diagnosticText(error instanceof Error ? error.message : 'Unknown tool error') }) }
      }
      const packageFile = join(repositoryRoot, 'node_modules/@bosdev/TestRunner/package.json')
      const packageInfo = z.object({ name: z.literal('@bosdev/TestRunner'), version: z.string() }).parse(JSON.parse(await readFile(packageFile, 'utf8')))
      const entry = await realpath(join(repositoryRoot, 'node_modules/@bosdev/TestRunner/dist/cli.mjs'))
      await diagnostic('runtime', { runtime, node: process.version, nodePath: process.execPath, nodeHash: digest(await readFile(process.execPath)), TestRunner: packageInfo.version, TestRunnerRuntime: env.TestRunner_RUNTIME, TestRunnerLauncher: env.TestRunner_COMMAND, launcherHash: digest(await readFile(TestRunnerBundleLauncher)), TestRunnerPath: entry, TestRunnerHash: digest(await readFile(entry)), procSelfReadable: await access('/proc/self/stat').then(() => true, () => false) })
    })()
    diagnosticTools.set(runtime, pending)
  }
  await pending
}

export async function withServiceCleanup(operation: () => Promise<void>, cleanup: Array<() => Promise<void>>, label: string): Promise<void> {
  const errors: unknown[] = []
  try { await operation() } catch (error) { errors.push(error) }
  for (const clean of cleanup) { try { await clean() } catch (error) { errors.push(error) } }
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1) throw new AggregateError(errors, `${label}: ${errors.map(error => diagnosticText(error instanceof Error ? error.message : 'Unknown failure')).join('; ')}`)
}
export const ssrService = 'consumer-nuxt-ssr'
export const devService = 'consumer-nuxt-dev'
export const devUrl = 'http://127.0.0.1:49171'
export const ssrUrl = 'http://127.0.0.1:49172'
const activePids = new Map<string, number>()
const toolsFile = join(workRoot, 'TestRunner-tools.json')
const toolsBin = join(workRoot, 'TestRunner-bin')
const Tools = z.object({ executable: z.string(), executableHash: z.string(), packageFile: z.string(), packageHash: z.string(), version: z.literal('12.18.0') }).strict()
const PnpmPackage = z.object({ name: z.literal('pnpm'), version: z.literal('12.18.0') })
const digest = (value: Buffer): string => createHash('sha256').update(value).digest('hex')
const executionManagerEnvironment = {
  PNPM_CONFIG_OFFLINE: 'true',
  PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: 'false',
  PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS: 'false',
  COREPACK_ENABLE_NETWORK: '0',
}

async function linkTool(name: string, target: string): Promise<void> {
  const path = join(toolsBin, name)
  try { await symlink(target, path) }
  catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
    assert.ok((await lstat(path)).isSymbolicLink(), `Refusing to replace non-symlink ${name} launcher`)
    if (await realpath(path) !== await realpath(target)) {
      await rm(path)
      await symlink(target, path)
    }
  }
}

export async function prepareNuxtServiceTools(): Promise<void> {
  assert.ok(process.env.npm_execpath, 'Prepare Nuxt service tools through pinned pnpm exec node')
  const executable = await realpath(process.env.npm_execpath)
  await access(executable, constants.X_OK)
  let directory = dirname(executable)
  let packageFile: string | undefined
  while (dirname(directory) !== directory) {
    const candidate = join(directory, 'package.json')
    try {
      const metadata: unknown = JSON.parse(await readFile(candidate, 'utf8'))
      if (PnpmPackage.safeParse(metadata).success) { packageFile = candidate; break }
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
    }
    directory = dirname(directory)
  }
  assert.ok(packageFile, 'Service launcher must be actual pinned pnpm, not a Corepack shim')
  await mkdir(toolsBin, { recursive: true })
  await mkdir(join(workRoot, 'TestRunner-home'), { recursive: true })
  await linkTool('pnpm', executable)
  await linkTool('node', process.execPath)
  const version = await runProcess(executable, ['--version'], {
    cwd: repositoryRoot,
    env: { ...setupEnvironment(), ...executionManagerEnvironment, HOME: join(workRoot, 'TestRunner-home'), PATH: [toolsBin, process.env.PATH].filter(value => value !== undefined).join(delimiter), NODE_OPTIONS: `--import=${join(repositoryRoot, 'tests/setup/offline.mjs')}` },
  })
  assert.equal(version.code, 0, version.stderr)
  assert.equal(version.stdout.trim(), '12.18.0')
  await writeFile(toolsFile, JSON.stringify({ executable, executableHash: digest(await readFile(executable)), packageFile, packageHash: digest(await readFile(packageFile)), version: '12.18.0' }, null, 2))
}

async function preparedTools() {
  const tools = Tools.parse(JSON.parse(await readFile(toolsFile, 'utf8')))
  assert.equal(await realpath(tools.executable), tools.executable)
  assert.equal(digest(await readFile(tools.executable)), tools.executableHash)
  assert.equal(digest(await readFile(tools.packageFile)), tools.packageHash)
  PnpmPackage.parse(JSON.parse(await readFile(tools.packageFile, 'utf8')))
  assert.equal(await realpath(join(toolsBin, 'pnpm')), tools.executable)
  assert.equal(await realpath(join(toolsBin, 'node')), await realpath(process.execPath))
  return tools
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
  try { await lstat(join(repositoryRoot, '.env')); throw new Error('Service tests require a project without an automatic TestRunner .env file') }
  catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error }
}

export async function serviceEnvironment(runtime = process.env.LEXAFLOW_OWNED_TestRunner_RUNTIME): Promise<NodeJS.ProcessEnv> {
  assert.ok(runtime, 'Run Nuxt service tests with tests/consumers/nuxt/run.ts')
  await validateRuntime(runtime)
  const tools = await preparedTools()
  return {
    ...setupEnvironment(),
    ...executionManagerEnvironment,
    PATH: [toolsBin, process.env.PATH].filter(value => value !== undefined).join(delimiter),
    HOME: join(workRoot, 'TestRunner-home'),
    LEXAFLOW_PNPM_LAUNCHER: tools.executable,
    TestRunner_COMMAND: TestRunnerBundleLauncher,
    TestRunner_RUNTIME: 'bundle',
    XDG_RUNTIME_DIR: runtime,
    LEXAFLOW_OWNED_TestRunner_RUNTIME: runtime,
    LEXAFLOW_TEST_LOOPBACK_PORTS: '49171,49172,24678',
    NODE_OPTIONS: `--import=${join(repositoryRoot, 'tests/setup/offline.mjs')}`,
  }
}

export async function TestRunner(args: string[], env: NodeJS.ProcessEnv) {
  assert.ok(env.XDG_RUNTIME_DIR)
  await validateRuntime(env.XDG_RUNTIME_DIR)
  const tools = await preparedTools()
  assert.equal(env.LEXAFLOW_PNPM_LAUNCHER, tools.executable)
  await toolDiagnostics(env)
  const operation = args[0] === '-s' && ['start', 'stop'].includes(args[2] ?? '') && [ssrService, devService].includes(args[3] ?? '') ? args[2] : undefined
  const startedAt = Date.now()
  if (operation !== undefined) await diagnostic('command-start', { runtime: env.XDG_RUNTIME_DIR, session: args[1], operation, name: args[3] })
  try {
    const result = await runProcess(process.execPath, [TestRunnerBundleLauncher, ...args], { cwd: repositoryRoot, env, timeoutMs: 45_000 })
    if (operation !== undefined) await diagnostic('command-result', { runtime: env.XDG_RUNTIME_DIR, session: args[1], operation, name: args[3], durationMs: Date.now() - startedAt, code: result.code, stdout: diagnosticText(result.stdout), stderr: diagnosticText(result.stderr) })
    return result
  } catch (error) {
    if (operation !== undefined) await diagnostic('command-error', { runtime: env.XDG_RUNTIME_DIR, session: args[1], operation, name: args[3], durationMs: Date.now() - startedAt, error: diagnosticText(error instanceof Error ? error.message : 'Unknown command failure') })
    throw error
  }
}

export async function ownedSession(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const result = await TestRunner(['ls', '--json'], env)
  if (result.code !== 0) return undefined
  const sessions = Sessions.parse(JSON.parse(result.stdout))
  assert.ok(sessions.length <= 1, 'Unexpected sessions in private runtime')
  const session = sessions[0]
  if (session === undefined) return undefined
  assert.equal(await realpath(session.projectDir), await realpath(repositoryRoot))
  assert.equal(await realpath(session.configPath), await realpath(join(repositoryRoot, '.TestRunner.mts')))
  return session.id
}

export async function daemonPid(env: NodeJS.ProcessEnv): Promise<number | undefined> {
  const result = await TestRunner(['daemon', 'status', '--json'], env)
  if (result.code !== 0) return undefined
  const parsed: unknown = JSON.parse(result.stdout)
  const status = Daemon.safeParse(parsed)
  if (!status.success) return undefined
  assert.ok(env.XDG_RUNTIME_DIR)
  const pid = Number((await readFile(join(env.XDG_RUNTIME_DIR, 'TestRunner/daemon.pid'), 'utf8')).trim())
  assert.equal(pid, status.data.pid)
  assert.notEqual(pid, process.pid)
  return pid
}

async function serviceStatus(env: NodeJS.ProcessEnv, id: string, name: string) {
  const result = await TestRunner(['-s', id, 'ps', '--json'], env)
  assert.equal(result.code, 0, result.stderr)
  const status = Services.parse(JSON.parse(result.stdout)).find(service => service.name === name)
  assert.ok(status, `${name} service is not registered`)
  const safeStatus = { ...status, ...(status.lastError === undefined ? {} : { lastError: diagnosticText(status.lastError) }) }
  const snapshot = JSON.stringify(safeStatus)
  const key = `${env.XDG_RUNTIME_DIR}:${id}:${name}`
  if (diagnosticSnapshots.get(key) !== snapshot) {
    await diagnostic('service-status', { runtime: env.XDG_RUNTIME_DIR, session: id, ...safeStatus })
    diagnosticSnapshots.set(key, snapshot)
  }
  return safeStatus
}

async function startNuxtService(name: string, url: string): Promise<{ url: string; pid: number }> {
  const env = await serviceEnvironment()
  const id = await ownedSession(env)
  assert.ok(id, 'No owned hosted TestRunner session')
  const before = await serviceStatus(env, id, name)
  assert.equal(before.state, 'stopped', `${name} fixture service must start stopped: ${JSON.stringify(before)}`)
  const result = await TestRunner(['-s', id, 'start', name], env)
  assert.equal(result.code, 0, result.stderr)
  const pid = await poll(async () => {
    const status = await serviceStatus(env, id, name)
    assert.notEqual(status.state, 'error', `${name} service failed to start: ${JSON.stringify(status)}`)
    return status.state === 'ready' ? status.pid : undefined
  }, `${name} service readiness`, 90_000)
  activePids.set(name, pid)
  await poll(async () => {
    try { const response = await fetch(url, { signal: AbortSignal.timeout(1000) }); await response.arrayBuffer(); return response.ok ? true : undefined }
    catch { return undefined }
  }, `${name} HTTP readiness`)
  return { url, pid }
}

async function stopNuxtService(name: string, url: string): Promise<void> {
  const env = await serviceEnvironment()
  const id = await ownedSession(env)
  assert.ok(id, 'Owned session vanished before service cleanup')
  const status = await serviceStatus(env, id, name)
  const pid = activePids.get(name) ?? status.pid
  const result = await TestRunner(['-s', id, 'stop', name], env)
  assert.equal(result.code, 0, result.stderr)
  let lastStatus = status
  try {
    await poll(async () => {
      lastStatus = await serviceStatus(env, id, name)
      return lastStatus.state === 'stopped' ? true : undefined
    }, `${name} stopped state`)
  } catch (error) { throw new Error(`${name} did not stop: ${JSON.stringify(lastStatus)}`, { cause: error }) }
  if (pid !== undefined) await poll(async () => !alive(pid) ? true : undefined, `${name} process exit`)
  await poll(async () => {
    try { const response = await fetch(url, { signal: AbortSignal.timeout(500) }); await response.arrayBuffer(); return undefined }
    catch { return true }
  }, `${name} port closure`)
  activePids.delete(name)
}

export async function startNuxtSSR() { return await startNuxtService(ssrService, ssrUrl) }
export async function stopNuxtSSR() { await stopNuxtService(ssrService, ssrUrl) }
export async function startNuxtDev() { return await startNuxtService(devService, devUrl) }
export async function stopNuxtDev() { await stopNuxtService(devService, devUrl) }

export async function nuxtDevLogs(): Promise<string> {
  const env = await serviceEnvironment()
  const id = await ownedSession(env)
  assert.ok(id, 'No owned hosted TestRunner session')
  const result = await TestRunner(['-s', id, 'logs', devService, '--tail', '200'], env)
  assert.equal(result.code, 0, result.stderr)
  return result.stdout + result.stderr
}
