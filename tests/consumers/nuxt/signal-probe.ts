import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { alive, poll, serviceEnvironment, TestRunner } from '../helpers/nuxt-services.ts'
import { repositoryRoot, setupEnvironment, workRoot } from '../helpers/process.ts'

const Identity = z.object({ runtime: z.string(), session: z.string(), daemonPid: z.number().int().positive(), runnerPid: z.number().int().positive() }).strict()
const Browser = z.object({ session: z.string(), socketDirectory: z.string(), directory: z.string(), groups: z.array(z.number().int().positive()), pids: z.array(z.number().int().positive()), ready: z.boolean() })
const Services = z.array(z.object({ name: z.string(), state: z.string(), pid: z.number().int().positive().optional() }))
const signal = z.enum(['SIGINT', 'SIGTERM']).parse(process.argv[2] ?? 'SIGTERM')
const entry = z.enum(['consumer', 'ci']).parse(process.argv[3] ?? 'consumer')
const evidenceName = entry === 'ci' ? `ci-${signal}` : signal
const child = spawn(process.execPath, [join(repositoryRoot, entry === 'ci' ? 'tests/consumers/ci-run.ts' : 'tests/consumers/nuxt/run.ts')], {
  cwd: repositoryRoot,
  env: { ...setupEnvironment(), NODE_OPTIONS: `--import=${join(repositoryRoot, 'tests/setup/offline.mjs')}` },
  stdio: ['ignore', 'pipe', 'pipe'],
})
const stdout: Buffer[] = []
const stderr: Buffer[] = []
let finished = false
const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
  child.once('error', reject)
  child.once('close', (code, exitSignal) => { finished = true; resolve({ code, signal: exitSignal }) })
})
void exit.catch(() => {})
child.stdout.on('data', (data: Buffer) => stdout.push(data))
child.stderr.on('data', (data: Buffer) => stderr.push(data))
const pids = new Set<number>()
async function captureTree(pid: number): Promise<void> {
  if (pids.has(pid)) return
  pids.add(pid)
  try {
    for (const task of await readdir(`/proc/${pid}/task`)) {
      try {
        const children = (await readFile(`/proc/${pid}/task/${task}/children`, 'utf8')).trim().split(/\s+/).filter(Boolean).map(Number)
        for (const descendant of children) { assert.ok(Number.isInteger(descendant) && descendant > 0); await captureTree(descendant) }
      } catch (error) { if (!(error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ESRCH'))) throw error }
    }
  } catch (error) { if (!(error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ESRCH'))) throw error }
}
try {
  const identity = await poll(async () => {
    const line = Buffer.concat(stdout).toString('utf8').split('\n').find(value => value.startsWith('OWNED_CONSUMER_RUNNER='))
    if (line !== undefined) return Identity.parse(JSON.parse(line.slice('OWNED_CONSUMER_RUNNER='.length)))
    assert.ok(!finished, Buffer.concat(stderr).toString('utf8'))
    return undefined
  }, 'owned runner identity', 90_000)
  assert.equal(identity.runnerPid, child.pid)
  const env = await serviceEnvironment(identity.runtime)
  const browser = await poll(async () => {
    assert.ok(!finished, Buffer.concat(stdout).toString('utf8') + Buffer.concat(stderr).toString('utf8'))
    for (const entry of await readdir(identity.runtime, { withFileTypes: true })) {
      if (!entry.name.startsWith('b-')) continue
      assert.ok(entry.isDirectory() && !entry.isSymbolicLink())
      try {
        const record = Browser.parse(JSON.parse(await readFile(join(identity.runtime, entry.name, 'session.json'), 'utf8')))
        assert.equal(record.socketDirectory, join(identity.runtime, entry.name))
        if (record.ready) return record
      } catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error }
    }
    return undefined
  }, 'actual hydrated browser before OS signal', 180_000)
  const services = await TestRunner(['-s', identity.session, 'ps', '--json'], env)
  assert.equal(services.code, 0, services.stderr)
  const running = Services.parse(JSON.parse(services.stdout)).filter(service => service.state === 'ready' && service.pid !== undefined)
  assert.ok(running.some(service => service.name === 'consumer-nuxt-ssr'), 'Signal proof requires an active SSR server')
  const browserPids: number[] = [...browser.pids]
  for (const entry of await readdir('/proc')) {
    if (!/^\d+$/.test(entry)) continue
    try {
      const stat = await readFile(`/proc/${entry}/stat`, 'utf8')
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      if (browser.groups.includes(Number(fields[2])) && !browserPids.includes(Number(entry))) browserPids.push(Number(entry))
    } catch (error) { if (!(error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ESRCH'))) throw error }
  }
  assert.ok(browserPids.length > 1, 'Signal proof requires actual browser processes')
  for (const pid of [identity.runnerPid, identity.daemonPid, ...browserPids]) await captureTree(pid)
  for (const service of running) { assert.ok(service.pid); await captureTree(service.pid) }
  const startedAt = Date.now()
  assert.equal(child.kill(signal), true)
  const result = await poll(async () => finished ? await exit : undefined, 'signal-triggered outer cleanup', 90_000)
  assert.equal(result.signal, null, 'Outer runner handles signal through cleanup')
  assert.notEqual(result.code, 0, 'Interrupted suite remains a failure')
  for (const pid of pids) await poll(async () => !alive(pid) ? true : undefined, `captured signal process ${pid} exit`, 15_000)
  await assert.rejects(lstat(identity.runtime), { code: 'ENOENT' })
  const shutdown = z.object({ pids: z.array(z.number().int().positive()), allExited: z.literal(true) }).parse(JSON.parse(await readFile(join(browser.directory, 'shutdown.json'), 'utf8')))
  assert.ok(shutdown.pids.length > 1)
  await mkdir(join(workRoot, 'signal'), { recursive: true })
  await writeFile(join(workRoot, `signal/${evidenceName}.json`), JSON.stringify({ signal, identity, result, elapsedMs: Date.now() - startedAt, pids: [...pids], browserPids, browserShutdown: shutdown, services: running, allExited: true, runtimeRemoved: true }, null, 2))
  console.log(`SIGNAL_PROOF=${JSON.stringify({ signal, pids: pids.size, browserPids: browserPids.length, result, allExited: true })}`)
} finally {
  if (!finished) {
    child.kill(signal)
    await poll(async () => finished ? true : undefined, 'failed probe owned runner cleanup', 90_000)
  }
  await mkdir(join(workRoot, 'signal'), { recursive: true })
  await writeFile(join(workRoot, `signal/${evidenceName}.log`), Buffer.concat([...stdout, ...stderr]))
}
