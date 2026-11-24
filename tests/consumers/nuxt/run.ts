import assert from 'node:assert/strict'
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { cleanupOwnedBrowsers } from '../helpers/browser.ts'
import { alive, daemonPid, devService, ownedSession, poll, serviceEnvironment, ssrService, validateRuntime, TestRunner, TestRunnerBundleLauncher } from '../helpers/nuxt-services.ts'
import { redactDiagnostic, repositoryRoot, runProcess, workRoot } from '../helpers/process.ts'

assert.equal(process.argv.length, 2, 'The owned consumer runner accepts no arguments')
const runtime = await mkdtemp('/tmp/lf-nuxt-')
await chmod(runtime, 0o700)
await mkdir(join(workRoot, 'TestRunner-home'), { recursive: true })
await writeFile(join(workRoot, 'nuxt-service-status.log'), JSON.stringify({ event: 'owned-run', runtime, node: process.version, pid: process.pid }) + '\n')
const env = await serviceEnvironment(runtime).catch(async error => {
  await rm(runtime, { recursive: true })
  throw error
})
let session: string | undefined
let pid: number | undefined
let failure: unknown
let finished = false
let interrupted: NodeJS.Signals | undefined
let notifyInterrupt!: () => void
const interrupt = new Promise<void>(resolve => { notifyInterrupt = resolve })
const onInterrupt = (signal: NodeJS.Signals): void => { interrupted ??= signal; notifyInterrupt() }
const onSigint = (): void => onInterrupt('SIGINT')
const onSigterm = (): void => onInterrupt('SIGTERM')
process.on('SIGINT', onSigint)
process.on('SIGTERM', onSigterm)
assert.ok(env.LEXAFLOW_PNPM_LAUNCHER)
const task = runProcess(process.execPath, [TestRunnerBundleLauncher, 'run', 'test:consumer', '--no-start'], {
  cwd: repositoryRoot, env, timeoutMs: 900_000, maxOutputBytes: 8_000_000, logFile: join(workRoot, 'consumer.log'),
}).then(result => ({ result }), (error: unknown) => ({ error })).finally(() => { finished = true })

try {
  session = await poll(async () => {
    const current = await ownedSession(env)
    if (current !== undefined) return current
    if (finished) {
      const outcome = await task
      if ('error' in outcome) throw outcome.error
      throw new Error(`Hosted task exited before session capture with code ${outcome.result.code}. See consumer.log`)
    }
    return undefined
  }, 'owned consumer session', 60_000)
  pid = await poll(async () => await daemonPid(env), 'owned daemon identity')
  process.stdout.write(`OWNED_CONSUMER_RUNNER=${JSON.stringify({ runtime, session, daemonPid: pid, runnerPid: process.pid })}\n`)
  const outcome = await Promise.race([task, interrupt.then(() => ({ interrupted: true }))])
  if ('interrupted' in outcome) throw new Error(`Consumer runner interrupted by ${interrupted}`)
  if ('error' in outcome) throw outcome.error
  const { result } = outcome
  process.stdout.write(redactDiagnostic(result.stdout))
  process.stderr.write(redactDiagnostic(result.stderr))
  assert.equal(result.code, 0, 'Hosted consumer suite failed')
} catch (error) { failure = error }
finally {
  const cleanup = async (label: string, operation: () => Promise<void>): Promise<boolean> => {
    try { await operation(); return true }
    catch (error) { failure = failure === undefined ? error : new AggregateError([failure, error], label); return false }
  }
  let current: string | undefined
  await cleanup('Consumer identity capture failed', async () => {
    await validateRuntime(runtime)
    pid ??= await daemonPid(env)
    const observed = await ownedSession(env)
    if (session !== undefined && observed !== undefined) assert.equal(observed, session)
    current = observed
  })
  if (current !== undefined) {
    const id = current
    for (const [service, filename] of [[ssrService, 'nuxt-ssr-service.log'], [devService, 'nuxt-dev-service.log']]) {
      assert.ok(service && filename)
      await cleanup(`Consumer ${service} logs failed`, async () => {
        await mkdir(workRoot, { recursive: true })
        const logs = await TestRunner(['-s', id, 'logs', service, '--tail', '200'], env)
        await writeFile(join(workRoot, filename), logs.stdout + logs.stderr)
      })
      await cleanup(`Consumer ${service} stop failed`, async () => {
        const stopped = await TestRunner(['-s', id, 'stop', service], env)
        assert.equal(stopped.code, 0, stopped.stderr)
      })
    }
    await cleanup('Consumer session cancellation failed', async () => {
      const down = await TestRunner(['-s', id, 'down'], env)
      assert.equal(down.code, 0, down.stderr)
    })
  }
  let taskSettled = await cleanup('Consumer hosted task did not settle', async () => {
    await poll(async () => finished ? true : undefined, 'cancelled hosted task settlement', 45_000)
    await task
  })
  let browsersCleaned = false
  if (taskSettled) browsersCleaned = await cleanup('Consumer browser cleanup failed', async () => await cleanupOwnedBrowsers(runtime))
  await cleanup('Consumer daemon shutdown failed', async () => {
    await validateRuntime(runtime)
    const stopped = await TestRunner(['daemon', 'stop'], env)
    assert.equal(stopped.code, 0, stopped.stderr)
  })
  if (!taskSettled) taskSettled = await cleanup('Consumer hosted task backstop did not settle', async () => {
    await poll(async () => finished ? true : undefined, 'daemon-cancelled hosted task settlement', 45_000)
    await task
  })
  if (taskSettled && !browsersCleaned) browsersCleaned = await cleanup('Consumer browser backstop cleanup failed', async () => await cleanupOwnedBrowsers(runtime))
  await cleanup('Consumer runtime verification failed', async () => {
    const ownedPid = pid
    if (ownedPid !== undefined) await poll(async () => !alive(ownedPid) ? true : undefined, 'owned daemon exit')
    for (const file of ['daemon.sock', 'daemon.pid', 'spawn.lock']) {
      await poll(async () => {
        try { await lstat(join(runtime, 'TestRunner', file)); return undefined }
        catch (error) { if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return true; throw error }
      }, `removed daemon ${file}`)
    }
    try { await copyFile(join(runtime, 'TestRunner/daemon.log'), join(workRoot, 'nuxt-TestRunner-daemon.log')) }
    catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error }
    assert.ok(taskSettled && browsersCleaned, 'Preserving runtime after incomplete task/browser cleanup')
    assert.deepEqual((await readdir(runtime)).filter(entry => entry.startsWith('b-')), [], 'Preserving unclosed browser registry')
    await rm(runtime, { recursive: true })
  })
  process.off('SIGINT', onSigint)
  process.off('SIGTERM', onSigterm)
}
if (interrupted !== undefined) process.exitCode = interrupted === 'SIGINT' ? 130 : 143
if (failure !== undefined) throw failure
