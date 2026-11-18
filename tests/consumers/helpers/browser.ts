import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { alive, poll, validateRuntime } from './nuxt-services.ts'
import { repositoryRoot, workRoot } from './process.ts'

const BrowserTools = z.object({ executable: z.string(), browser: z.string(), executableHash: z.string(), browserHash: z.string(), version: z.literal('agent-browser 0.41.1') }).strict()
const Envelope = z.object({ success: z.boolean(), data: z.unknown().optional(), error: z.unknown().optional() })
const Record = z.object({ session: z.string().regex(/^lexaflow-p05-[a-f0-9-]{36}$/), socketDirectory: z.string(), directory: z.string(), groups: z.array(z.number().int().positive()), pids: z.array(z.number().int().positive()), ready: z.boolean(), tools: BrowserTools }).strict()
const digest = (value: Buffer): string => createHash('sha256').update(value).digest('hex')

const supervisor = `import {spawn} from 'node:child_process';
let started=false;let child;
process.once('disconnect',()=>{if(!started)process.exit(1);else child?.kill('SIGTERM')});
process.once('message',()=>{started=true;child=spawn(process.argv[1],process.argv.slice(2),{stdio:['ignore','inherit','inherit']});child.once('error',()=>process.exit(1));child.once('close',code=>process.exit(code??1));});`

async function verifyTools(tools: z.infer<typeof BrowserTools>): Promise<void> {
  for (const [file, hash] of [[tools.executable, tools.executableHash], [tools.browser, tools.browserHash]]) {
    assert.ok(file && hash)
    assert.equal(await realpath(file), file)
    assert.equal(digest(await readFile(file)), hash, 'Prepared browser executable changed')
  }
}

async function groupPids(groups: number[]): Promise<number[]> {
  const pids: number[] = []
  for (const entry of await readdir('/proc')) {
    if (!/^\d+$/.test(entry)) continue
    try {
      const stat = await readFile(`/proc/${entry}/stat`, 'utf8')
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      if (groups.includes(Number(fields[2]))) pids.push(Number(entry))
    } catch (error) { if (!(error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ESRCH'))) throw error }
  }
  return pids
}

export class ConsumerBrowser {
  readonly session: string
  readonly directory: string
  private readonly record: z.infer<typeof Record>
  private constructor(record: z.infer<typeof Record>) {
    this.record = record
    this.session = record.session
    this.directory = record.directory
  }

  static async create(): Promise<ConsumerBrowser> {
    const runtime = process.env.LEXAFLOW_OWNED_TestRunner_RUNTIME
    assert.ok(runtime)
    await validateRuntime(runtime)
    const tools = BrowserTools.parse(JSON.parse(await readFile(join(workRoot, 'browser-tools.json'), 'utf8')))
    await verifyTools(tools)
    const session = `lexaflow-p05-${randomUUID()}`
    const socketDirectory = await mkdtemp(join(runtime, 'b-'))
    await chmod(socketDirectory, 0o700)
    const directory = join(workRoot, 'browsers', session)
    await mkdir(directory, { recursive: true })
    await mkdir(join(socketDirectory, 'home'))
    await mkdir(join(socketDirectory, 'tmp'))
    await writeFile(join(socketDirectory, 'config.json'), '{}')
    const instance = new ConsumerBrowser({ session, directory, socketDirectory, groups: [], pids: [], ready: false, tools })
    await instance.save()
    return instance
  }

  private async save(): Promise<void> {
    const path = join(this.record.socketDirectory, 'session.json')
    await writeFile(`${path}.tmp`, JSON.stringify(this.record))
    await rename(`${path}.tmp`, path)
  }

  async command(args: string[]): Promise<unknown> {
    const { socketDirectory, tools } = this.record
    const result = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '--eval', supervisor, '--', tools.executable,
        '--config', join(socketDirectory, 'config.json'), '--session', this.session,
        '--executable-path', tools.browser, '--allowed-domains', '127.0.0.1', '--no-webmcp', '--json', ...args], {
        cwd: repositoryRoot,
        env: { HOME: join(socketDirectory, 'home'), TMPDIR: join(socketDirectory, 'tmp'), AGENT_BROWSER_SOCKET_DIR: socketDirectory, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', NO_COLOR: '1' },
        detached: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      })
      const stdout: Buffer[] = []
      const stderr: Buffer[] = []
      let bytes = 0
      let failure: Error | undefined
      const stop = (error: Error): void => {
        failure ??= error
        if (child.pid !== undefined) {
          try { process.kill(-child.pid, 'SIGKILL') }
          catch (cause) { if (!(cause instanceof Error && 'code' in cause && cause.code === 'ESRCH')) failure ??= new Error('Browser command cleanup failed', { cause }) }
        }
      }
      const timer = setTimeout(() => stop(new Error('Browser command deadline exceeded')), 60_000)
      const collect = (chunks: Buffer[]) => (chunk: Buffer): void => {
        bytes += chunk.length
        if (bytes > 4_000_000) { stop(new Error('Browser command output limit exceeded')); return }
        chunks.push(chunk)
      }
      assert.ok(child.stdout && child.stderr)
      child.stdout.on('data', collect(stdout))
      child.stderr.on('data', collect(stderr))
      child.once('error', error => { failure = error })
      child.once('close', code => {
        clearTimeout(timer)
        if (failure !== undefined) reject(failure)
        else resolve({ code: code ?? 1, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') })
      })
      void (async () => {
        assert.ok(child.pid)
        this.record.groups.push(child.pid)
        await this.save()
        child.send('start')
      })().catch(error => stop(error instanceof Error ? error : new Error('Browser registration failed')))
    })
    assert.equal(result.code, 0, `Browser ${args[0]} failed: ${result.stdout}\n${result.stderr}`)
    const envelope = Envelope.parse(JSON.parse(result.stdout))
    assert.equal(envelope.success, true, JSON.stringify(envelope.error))
    return envelope.data
  }

  async evaluate(expression: string): Promise<unknown> {
    const data = z.object({ result: z.unknown() }).parse(await this.command(['eval', '-b', Buffer.from(expression).toString('base64')]))
    return data.result
  }

  async waitText(selector: string, expected: string): Promise<void> {
    await this.command(['wait', '--fn', `document.querySelector(${JSON.stringify(`[data-testid="${selector}"]`)})?.textContent === ${JSON.stringify(expected)}`])
  }

  async open(url: string): Promise<void> {
    const target = new URL(url)
    assert.equal(target.hostname, '127.0.0.1')
    assert.ok(['49171', '49172'].includes(target.port))
    await this.command(['open', url])
    await this.waitText('hydrated', 'true')
    this.record.pids = await this.ownedPids()
    assert.ok(this.record.pids.length > 1, 'Expected actual owned browser child processes')
    this.record.ready = true
    await this.save()
  }

  async evidence(name: string): Promise<{ errors: unknown; console: unknown }> {
    const errors = await this.command(['errors'])
    const console = await this.command(['console'])
    const requests = await this.command(['network', 'requests'])
    const resources = await this.evaluate('performance.getEntriesByType("resource").map(entry => ({ name: entry.name, startTime: entry.startTime, duration: entry.duration }))')
    await writeFile(join(this.directory, `${name}.json`), JSON.stringify({ errors, console, requests, resources }, null, 2))
    return { errors, console }
  }

  private async ownedPids(): Promise<number[]> {
    const roots = await groupPids(this.record.groups)
    try {
      const pid = Number(await readFile(join(this.record.socketDirectory, `${this.session}.pid`), 'utf8'))
      assert.ok(Number.isInteger(pid) && pid > 0)
      roots.push(pid)
    } catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error }
    const pids = new Set<number>()
    const visit = async (pid: number): Promise<void> => {
      if (pids.has(pid)) return
      pids.add(pid)
      try {
        for (const thread of await readdir(`/proc/${pid}/task`)) {
          try {
            const children = (await readFile(`/proc/${pid}/task/${thread}/children`, 'utf8')).trim().split(/\s+/).filter(Boolean).map(Number)
            for (const child of children) { assert.ok(Number.isInteger(child) && child > 0); await visit(child) }
          } catch (error) { if (!(error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ESRCH'))) throw error }
        }
      } catch (error) { if (!(error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ESRCH'))) throw error }
    }
    for (const pid of roots) await visit(pid)
    return [...new Set([...this.record.pids, ...pids])]
  }

  async close(): Promise<void> {
    let failure: unknown
    if ((await this.ownedPids()).some(pid => alive(pid))) {
      try { await this.evidence('final') } catch (error) { failure = error }
    }
    const pids = await this.ownedPids()
    this.record.pids = pids
    await this.save()
    const live = pids.some(pid => alive(pid))
    if (live) await this.command(['close'])
    for (const pid of pids) await poll(async () => !alive(pid) ? true : undefined, `browser process ${pid} exit`)
    assert.deepEqual(await groupPids(this.record.groups), [], 'Owned browser process group remains after close')
    for (const extension of live ? ['sock', 'pid', 'stream', 'version', 'config', 'engine'] : []) {
      await poll(async () => {
        try { await lstat(join(this.record.socketDirectory, `${this.session}.${extension}`)); return undefined }
        catch (error) { if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return true; throw error }
      }, `browser ${extension} removal`)
    }
    await writeFile(join(this.directory, 'shutdown.json'), JSON.stringify({ pids, allExited: true }, null, 2))
    await rm(this.record.socketDirectory, { recursive: true })
    if (failure !== undefined) throw failure
  }

  static async cleanup(runtime: string): Promise<void> {
    await validateRuntime(runtime)
    const errors: unknown[] = []
    for (const entry of await readdir(runtime, { withFileTypes: true })) {
      if (!entry.name.startsWith('b-')) continue
      try {
        assert.ok(entry.isDirectory() && !entry.isSymbolicLink())
        const directory = join(runtime, entry.name)
        assert.equal(await realpath(directory), directory)
        assert.equal((await lstat(directory)).mode & 0o777, 0o700)
        const record = Record.parse(JSON.parse(await readFile(join(directory, 'session.json'), 'utf8')))
        assert.equal(record.socketDirectory, directory)
        assert.equal(record.directory, join(workRoot, 'browsers', record.session))
        await verifyTools(record.tools)
        await new ConsumerBrowser(record).close()
      } catch (error) { errors.push(error) }
    }
    if (errors.length > 0) throw new AggregateError(errors, 'Owned browser cleanup failed')
  }
}

export async function cleanupOwnedBrowsers(runtime: string): Promise<void> { await ConsumerBrowser.cleanup(runtime) }
