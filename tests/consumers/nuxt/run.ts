import assert from 'node:assert/strict'
import { chmod, copyFile, lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { alive, daemonPid, ownedSession, poll, serviceEnvironment, ssrService, validateRuntime, TestRunner } from '../helpers/nuxt-services.ts'
import { repositoryRoot, runProcess, workRoot } from '../helpers/process.ts'

assert.equal(process.argv.length, 2, 'The owned consumer runner accepts no arguments')
const runtime = await mkdtemp('/tmp/lf-nuxt-')
await chmod(runtime, 0o700)
await mkdir(join(workRoot, 'TestRunner-home'), { recursive: true })
const env = await serviceEnvironment(runtime).catch(async error => {
  await rm(runtime, { recursive: true })
  throw error
})
let session: string | undefined
let pid: number | undefined
let failure: unknown
let finished = false
assert.ok(env.LEXAFLOW_PNPM_LAUNCHER)
const task = runProcess(env.LEXAFLOW_PNPM_LAUNCHER, ['exec', 'TestRunner', 'run', 'test:consumer', '--no-start'], {
  cwd: repositoryRoot, env, timeoutMs: 900_000, maxOutputBytes: 8_000_000,
}).then(result => ({ result }), (error: unknown) => ({ error })).finally(() => { finished = true })

try {
  session = await poll(async () => {
    const current = await ownedSession(env)
    if (current !== undefined) return current
    assert.ok(!finished, 'Hosted task exited before session capture')
    return undefined
  }, 'owned consumer session', 60_000)
  pid = await poll(async () => await daemonPid(env), 'owned daemon identity')
  const outcome = await task
  if ('error' in outcome) throw outcome.error
  const { result } = outcome
  process.stdout.write(result.stdout)
  process.stderr.write(result.stderr)
  assert.equal(result.code, 0, 'Hosted consumer suite failed')
} catch (error) { failure = error }
finally {
  try {
    await validateRuntime(runtime)
    pid ??= await daemonPid(env)
    const current = await ownedSession(env)
    if (current !== undefined) {
      if (session !== undefined) assert.equal(current, session)
      const logs = await TestRunner(['-s', current, 'logs', ssrService, '--tail', '200'], env)
      await mkdir(workRoot, { recursive: true })
      await writeFile(join(workRoot, 'nuxt-ssr-service.log'), logs.stdout + logs.stderr)
      const stopped = await TestRunner(['-s', current, 'stop', ssrService], env)
      assert.equal(stopped.code, 0, stopped.stderr)
      const down = await TestRunner(['-s', current, 'down'], env)
      assert.equal(down.code, 0, down.stderr)
    }
  } catch (error) { failure = failure === undefined ? error : new AggregateError([failure, error], 'Consumer session cleanup failed') }
  try {
    await validateRuntime(runtime)
    const stopped = await TestRunner(['daemon', 'stop'], env)
    assert.equal(stopped.code, 0, stopped.stderr)
    await task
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
    await rm(runtime, { recursive: true })
  } catch (error) { failure = failure === undefined ? error : new AggregateError([failure, error], 'Consumer daemon cleanup failed') }
}
if (failure !== undefined) throw failure
