import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { getEventListeners, once } from 'node:events'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { assertWriteLease, canonicalResourceCache, canonicalWriteResource, withWriteResources, writeResourceGuardPath } from '../../src/lock/coordinator'

const moduleUrl = pathToFileURL(fileURLToPath(new URL('../../src/lock/coordinator.ts', import.meta.url))).href
let root: string
const children: ChildProcess[] = []

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(process.cwd(), '.lock-coordinator-'))
})
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(children.splice(0).map(async child => {
    if (child.exitCode !== null || child.signalCode !== null) return
    const exited = once(child, 'exit')
    child.kill('SIGKILL')
    await exited
  }))
  await fs.rm(root, { recursive: true, force: true })
})

function writer(resources: string[], pause?: string) {
  const script = `
    import { promises as fs } from 'node:fs';
    import path from 'node:path';
    import { withWriteResources } from ${JSON.stringify(moduleUrl)};
    const commands = new Set();
    const listeners = new Map();
    process.on('message', command => {
      const listener = listeners.get(command);
      if (listener) { listeners.delete(command); listener(); }
      else commands.add(command);
    });
    function command(name) {
      if (commands.delete(name)) return Promise.resolve();
      return new Promise(resolve => listeners.set(name, resolve));
    }
    const pause = ${JSON.stringify(pause)};
    if (pause === 'acquired') {
      const rename = fs.rename;
      fs.rename = async (...args) => {
        const result = await rename(...args);
        fs.rename = rename;
        process.send('acquired');
        await command('continue');
        return result;
      };
    } else if (pause === 'publish') {
      const rename = fs.rename;
      fs.rename = async (...args) => {
        process.send('publishing');
        await command('publish');
        fs.rename = rename;
        return rename(...args);
      };
    } else if (pause) {
      const unlink = fs.unlink;
      fs.unlink = async target => {
        if (path.basename(target) === pause) {
          process.send('reclaiming');
          await command('reclaim');
        }
        return unlink(target);
      };
    }
    process.send('ready');
    await command('start');
    let notified = false;
    try {
      await withWriteResources(${JSON.stringify(resources)}, async () => {
        process.send('entered');
        await command('release');
      }, { timeoutMs: 10000, onWait() {
        if (!notified) { notified = true; process.send('waiting'); }
      }});
      process.send('done');
    } catch (error) {
      process.send('error:' + error.stack);
      process.exitCode = 1;
    }
    process.disconnect();
  `
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  })
  children.push(child)
  const messages: string[] = []
  let stderr = ''
  child.stderr?.on('data', chunk => { stderr += String(chunk) })
  child.on('message', message => { if (typeof message === 'string') messages.push(message) })
  return {
    child,
    messages,
    send(message: string) { child.send(message) },
    wait(message: string): Promise<void> {
      if (messages.includes(message)) return Promise.resolve()
      return new Promise((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer)
          child.off('message', onMessage)
          child.off('exit', onExit)
          child.off('error', onError)
        }
        const onMessage = (value: unknown) => {
          if (value === message) { cleanup(); resolve() }
          else if (typeof value === 'string' && value.startsWith('error:')) { cleanup(); reject(new Error(value)) }
        }
        const onExit = () => { cleanup(); reject(new Error(`Exited before ${message}: ${stderr}`)) }
        const onError = (error: Error) => { cleanup(); reject(error) }
        const timer = setTimeout(() => { cleanup(); reject(new Error(`Timed out waiting for ${message}: ${messages}; ${stderr}`)) }, 12000)
        child.on('message', onMessage)
        child.on('exit', onExit)
        child.on('error', onError)
      })
    },
  }
}

async function deadOwner(resource: string): Promise<string> {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
  await once(child, 'exit')
  if (!child.pid) throw new Error('Missing child PID')
  const owner = { pid: child.pid, token: randomUUID(), startedAt: new Date().toISOString() }
  const filename = `${owner.pid}-${owner.token}.owner`
  const guard = writeResourceGuardPath(resource)
  await fs.mkdir(guard)
  await fs.writeFile(path.join(guard, filename), JSON.stringify(owner))
  return filename
}

async function finish(child: ReturnType<typeof writer>) {
  child.send('release')
  await child.wait('done')
}

describe('local write resource coordination', () => {
  it('canonicalizes existing symlinks and missing descendants, deduplicating shared files', async () => {
    const real = path.join(root, 'real')
    const alias = path.join(root, 'alias')
    await fs.mkdir(real)
    await fs.symlink(real, alias, 'dir')
    await fs.writeFile(path.join(real, 'existing'), '')
    await fs.symlink(path.join(real, 'existing'), path.join(root, 'linked'))
    expect(await canonicalWriteResource(path.join(root, 'linked'))).toBe(path.join(real, 'existing'))
    expect(await canonicalWriteResource(path.join(alias, 'new', 'file'))).toBe(path.join(real, 'new', 'file'))
    await fs.symlink(path.join(real, 'missing'), path.join(root, 'dangling'))
    expect(await canonicalWriteResource(path.join(root, 'dangling', 'child', 'messages.json')))
      .toBe(path.join(real, 'missing', 'child', 'messages.json'))
    await withWriteResources([path.join(alias, 'new', 'file'), path.join(real, 'new', 'file')], async lease => {
      expect(lease.resources).toEqual([path.join(real, 'new', 'file')])
      expect(await fs.readdir(writeResourceGuardPath(lease.resources[0]!))).toEqual([`${lease.owner.pid}-${lease.owner.token}.owner`])
    })
  })

  it('serializes in-process aliases while independent resources progress', async () => {
    const a = path.join(root, 'a')
    const b = path.join(root, 'b')
    let release = () => {}
    let entered = () => {}
    const ready = new Promise<void>(resolve => { entered = resolve })
    const first = withWriteResources([a], async () => {
      entered()
      await new Promise<void>(resolve => { release = resolve })
    })
    await ready
    const abort = new AbortController()
    const second = withWriteResources([a], async () => { throw new Error('Must not enter') }, {
      signal: abort.signal, onWait: () => abort.abort(),
    })
    await expect(second).rejects.toMatchObject({ name: 'WriteResourceError', code: 'LOCK_CONTENDED', resources: [a], message: `Write acquisition cancelled: ${a}` })
    await expect(withWriteResources([b], async () => 'independent')).resolves.toBe('independent')
    release()
    await first
    await expect(withWriteResources([a], async () => 'released')).resolves.toBe('released')
  })

  it('reuses a canonical result within one planning pass and resolves a new pass afresh', async () => {
    const alias = path.join(root, 'alias')
    const first = path.join(root, 'first')
    const second = path.join(root, 'second')
    await Promise.all([fs.writeFile(first, ''), fs.writeFile(second, '')])
    await fs.symlink(first, alias)
    const canonicalize = canonicalResourceCache()
    await expect(canonicalize(alias)).resolves.toBe(first)
    await fs.unlink(alias)
    await fs.symlink(second, alias)
    await expect(canonicalize(alias)).resolves.toBe(first)
    await expect(canonicalResourceCache()(alias)).resolves.toBe(second)
  })

  it('acquires canonical files in the same order for either caller order', async () => {
    const a = path.join(root, 'a')
    const b = path.join(root, 'b')
    const rename = vi.spyOn(fs, 'rename')
    for (const resources of [[a, b], [b, a]]) {
      rename.mockClear()
      await withWriteResources(resources, async lease => {
        expect(lease.resources).toEqual([a, b])
        expect(rename.mock.calls.map(([, guard]) => guard)).toEqual([a, b].map(writeResourceGuardPath))
      })
    }
  })

  it('orders reversed child resource lists and permits independent child writers', async () => {
    const a = path.join(root, 'a')
    const b = path.join(root, 'b')
    const first = writer([b, a], 'acquired')
    const second = writer([a, b])
    const independent = writer([path.join(root, 'c')])
    await Promise.all([first.wait('ready'), second.wait('ready'), independent.wait('ready')])
    first.send('start')
    await first.wait('acquired')
    second.send('start')
    await second.wait('waiting')
    expect(second.messages).not.toContain('entered')
    independent.send('start')
    await independent.wait('entered')
    await finish(independent)
    first.send('continue')
    await first.wait('entered')
    await finish(first)
    await second.wait('entered')
    await finish(second)
    expect(await fs.readdir(root)).toEqual([])
  })

  it('bounds waits for live and unknown owners, including old timestamps', async () => {
    const resource = path.join(root, 'a')
    const guard = writeResourceGuardPath(resource)
    await fs.mkdir(guard)
    const owner = { pid: process.pid, token: randomUUID(), startedAt: '1970-01-01T00:00:00Z' }
    const filename = `${owner.pid}-${owner.token}.owner`
    const bytes = JSON.stringify(owner)
    await fs.writeFile(path.join(guard, filename), bytes)
    await expect(withWriteResources([resource], async () => {}, { timeoutMs: 0 })).rejects.toMatchObject({ code: 'LOCK_CONTENDED', resources: [resource], message: `Timed out waiting for write resources: ${resource}` })
    expect(await fs.readFile(path.join(guard, filename), 'utf8')).toBe(bytes)
    await fs.unlink(path.join(guard, filename))
    await fs.writeFile(path.join(guard, 'unknown'), '')
    await expect(withWriteResources([resource], async () => {}, { timeoutMs: 0 })).rejects.toMatchObject({ code: 'LOCK_CONTENDED' })
    expect(await fs.readdir(guard)).toEqual(['unknown'])
  })

  it('treats unknown PID liveness conservatively', async () => {
    const resource = path.join(root, 'a')
    const filename = await deadOwner(resource)
    vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('Permission denied'), { code: 'EPERM' }) })
    await expect(withWriteResources([resource], async () => {}, { timeoutMs: 0 })).rejects.toMatchObject({ code: 'LOCK_CONTENDED' })
    expect(await fs.readdir(writeResourceGuardPath(resource))).toEqual([filename])
  })

  it('preserves malformed and inconsistent ownership records even for a dead PID', async () => {
    const resource = path.join(root, 'a')
    const filename = await deadOwner(resource)
    const ownerPath = path.join(writeResourceGuardPath(resource), filename)
    for (const record of ['{broken', JSON.stringify({ pid: process.pid, token: randomUUID(), startedAt: 'unknown' })]) {
      await fs.writeFile(ownerPath, record)
      await expect(withWriteResources([resource], async () => {}, { timeoutMs: 0 })).rejects.toMatchObject({ code: 'LOCK_CONTENDED' })
      expect(await fs.readFile(ownerPath, 'utf8')).toBe(record)
    }
  })

  it('recovers a proven dead owner and abandoned empty guard', async () => {
    const resource = path.join(root, 'a')
    await deadOwner(resource)
    await expect(withWriteResources([resource], async () => 'recovered')).resolves.toBe('recovered')
    await fs.mkdir(writeResourceGuardPath(resource))
    await expect(withWriteResources([resource], async () => 'empty')).resolves.toBe('empty')
    expect(await fs.readdir(root)).toEqual([])
  })

  it('propagates an owner read failure and lets a later acquisition retry', async () => {
    const resource = path.join(root, 'messages.json')
    const filename = await deadOwner(resource)
    const guard = writeResourceGuardPath(resource)
    const fault = Object.assign(new Error('Owner read failed'), { code: 'EIO' })
    vi.spyOn(fs, 'readFile').mockRejectedValueOnce(fault)
    await expect(withWriteResources([resource], async () => {}, { timeoutMs: 0 })).rejects.toBe(fault)
    expect(await fs.readdir(root)).toEqual([path.basename(guard)])
    expect(await fs.readdir(guard)).toEqual([filename])
    await expect(withWriteResources([resource], async () => 'retried')).resolves.toBe('retried')
    expect(await fs.readdir(root)).toEqual([])
  })

  it.each(['ENOENT', 'EIO'])('distinguishes a vanished guard from a directory read fault (%s)', async code => {
    const resource = path.join(root, 'messages.json')
    const guard = writeResourceGuardPath(resource)
    await fs.mkdir(guard)
    await fs.writeFile(path.join(guard, 'unknown'), '')
    const error = Object.assign(new Error(code), { code })
    vi.spyOn(fs, 'readdir').mockImplementationOnce(async () => {
      if (code === 'ENOENT') await fs.rm(guard, { recursive: true })
      throw error
    })
    const acquisition = withWriteResources([resource], async () => 'acquired', { pollIntervalMs: 1 })
    if (code === 'EIO') {
      await expect(acquisition).rejects.toBe(error)
      expect(await fs.readdir(guard)).toEqual(['unknown'])
    } else {
      await expect(acquisition).resolves.toBe('acquired')
      expect(await fs.readdir(root)).toEqual([])
    }
  })

  it.each(['ENOENT', 'EIO'])('distinguishes a concurrent reclaim from an unlink fault (%s)', async code => {
    const resource = path.join(root, 'messages.json')
    const guard = writeResourceGuardPath(resource)
    const owner = path.join(guard, await deadOwner(resource))
    const unlink = fs.unlink.bind(fs)
    const error = Object.assign(new Error(code), { code })
    const remove = vi.spyOn(fs, 'unlink').mockImplementationOnce(async target => {
      if (code === 'ENOENT') await unlink(target)
      throw error
    })
    const acquisition = withWriteResources([resource], async () => 'acquired', { pollIntervalMs: 1 })
    if (code === 'EIO') {
      await expect(acquisition).rejects.toBe(error)
      expect(await fs.readdir(guard)).toEqual([path.basename(owner)])
    } else {
      await expect(acquisition).resolves.toBe('acquired')
      expect(await fs.readdir(root)).toEqual([])
    }
    expect(remove).toHaveBeenCalledWith(owner)
  })

  it('recovers guards left by an actual crashed writer', async () => {
    const resource = path.join(root, 'a')
    const child = writer([resource])
    await child.wait('ready')
    child.send('start')
    await child.wait('entered')
    const exited = once(child.child, 'exit')
    child.child.kill('SIGKILL')
    await exited
    await expect(withWriteResources([resource], async () => 'recovered')).resolves.toBe('recovered')
    expect(await fs.readdir(root)).toEqual([])
  })

  it('cancels an active filesystem wait and releases earlier guards', async () => {
    const a = path.join(root, 'a')
    const b = path.join(root, 'b')
    await fs.mkdir(writeResourceGuardPath(b))
    await fs.writeFile(path.join(writeResourceGuardPath(b), 'unknown'), '')
    const abort = new AbortController()
    await expect(withWriteResources([a, b], async () => {}, {
      signal: abort.signal,
      onWait: () => queueMicrotask(() => abort.abort()),
    })).rejects.toMatchObject({ code: 'LOCK_CONTENDED', resources: [a, b], message: `Write acquisition cancelled: ${a}, ${b}` })
    expect(await fs.readdir(root)).toEqual([path.basename(writeResourceGuardPath(b))])
    await expect(withWriteResources([a], async () => 'released')).resolves.toBe('released')
  })

  it('never publishes an empty guard while a child pauses before publication', async () => {
    const resource = path.join(root, 'a')
    const first = writer([resource], 'publish')
    await first.wait('ready')
    first.send('start')
    await first.wait('publishing')
    await expect(fs.stat(writeResourceGuardPath(resource))).rejects.toMatchObject({ code: 'ENOENT' })
    const second = writer([resource])
    await second.wait('ready')
    second.send('start')
    await second.wait('entered')
    first.send('publish')
    await first.wait('waiting')
    expect(first.messages).not.toContain('entered')
    expect(await fs.readdir(writeResourceGuardPath(resource))).toHaveLength(1)
    await finish(second)
    await first.wait('entered')
    await finish(first)
  })

  it('delayed dead-owner reclaimers cannot unlink a new live owner', async () => {
    const resource = path.join(root, 'a')
    const stale = await deadOwner(resource)
    const first = writer([resource], stale)
    const second = writer([resource], stale)
    await Promise.all([first.wait('ready'), second.wait('ready')])
    first.send('start')
    second.send('start')
    await Promise.all([first.wait('reclaiming'), second.wait('reclaiming')])
    first.send('reclaim')
    await first.wait('entered')
    const names = await fs.readdir(writeResourceGuardPath(resource))
    second.send('reclaim')
    await second.wait('waiting')
    expect(second.messages).not.toContain('entered')
    expect(await fs.readdir(writeResourceGuardPath(resource))).toEqual(names)
    await finish(first)
    await second.wait('entered')
    await finish(second)
  })

  it('releases partial acquisitions, cancellation and operation failures', async () => {
    const a = path.join(root, 'a')
    const b = path.join(root, 'b')
    const guard = writeResourceGuardPath(b)
    await fs.mkdir(guard)
    await fs.writeFile(path.join(guard, 'unknown'), '')
    await expect(withWriteResources([a, b], async () => {}, { timeoutMs: 0 })).rejects.toMatchObject({ code: 'LOCK_CONTENDED' })
    expect(await fs.readdir(root)).toEqual([path.basename(guard)])
    await expect(withWriteResources([a], async () => { throw new Error('operation failure') })).rejects.toThrow('operation failure')
    const abort = new AbortController()
    abort.abort()
    await expect(withWriteResources([a], async () => {}, { signal: abort.signal })).rejects.toMatchObject({ code: 'LOCK_CONTENDED' })
    await expect(withWriteResources([a], async () => 'released')).resolves.toBe('released')
    expect(await fs.readdir(root)).toEqual([path.basename(guard)])
  })

  it('skips the operation and releases the last guard when cancelled during publication', async () => {
    const file = path.join(root, 'data')
    const abort = new AbortController()
    const rename = fs.rename.bind(fs)
    vi.spyOn(fs, 'rename').mockImplementationOnce(async (from, to) => {
      await rename(from, to)
      abort.abort()
    })
    const operation = vi.fn(async () => 'acquired')
    await expect(withWriteResources([file], operation, { signal: abort.signal })).rejects.toMatchObject({
      code: 'LOCK_CONTENDED', resources: [file], message: `Write acquisition cancelled: ${file}`,
    })
    expect(operation).not.toHaveBeenCalled()
    expect(await fs.readdir(root)).toEqual([])
    expect(await withWriteResources([file], operation)).toBe('acquired')
  })

  it('does not publish a staged guard if cancellation arrives before rename', async () => {
    const resource = path.join(root, 'data')
    const abort = new AbortController()
    const write = fs.writeFile.bind(fs)
    vi.spyOn(fs, 'writeFile').mockImplementationOnce(async (...args) => {
      await write(...args)
      abort.abort()
    })
    const rename = vi.spyOn(fs, 'rename')
    const operation = vi.fn(async () => 'acquired')
    await expect(withWriteResources([resource], operation, { signal: abort.signal })).rejects.toMatchObject({
      code: 'LOCK_CONTENDED', message: `Write acquisition cancelled: ${resource}`,
    })
    expect(rename).not.toHaveBeenCalled()
    expect(operation).not.toHaveBeenCalled()
    expect(await fs.readdir(root)).toEqual([])
  })

  it('settles cancellation that arrives during listener registration and removes the listener', async () => {
    const resource = path.join(root, 'data')
    const guard = writeResourceGuardPath(resource)
    await fs.mkdir(guard)
    await fs.writeFile(path.join(guard, 'unknown'), '')
    const abort = new AbortController()
    const addListener = abort.signal.addEventListener.bind(abort.signal)
    vi.spyOn(abort.signal, 'addEventListener').mockImplementationOnce((...args) => {
      abort.abort()
      addListener(...args)
    })
    const onWait = vi.fn()
    await expect(withWriteResources([resource], async () => 'acquired', {
      signal: abort.signal, timeoutMs: 1_000, pollIntervalMs: 1, onWait,
    })).rejects.toMatchObject({ code: 'LOCK_CONTENDED', message: `Write acquisition cancelled: ${resource}` })
    expect(onWait).toHaveBeenCalledExactlyOnceWith(resource)
    expect(getEventListeners(abort.signal, 'abort')).toEqual([])
  })

  it('does not remove a replaced token or altered ownership record on release', async () => {
    const resource = path.join(root, 'a')
    const guard = writeResourceGuardPath(resource)
    await withWriteResources([resource], async lease => {
      const own = `${lease.owner.pid}-${lease.owner.token}.owner`
      await fs.writeFile(path.join(guard, own), 'replacement')
    })
    const [own] = await fs.readdir(guard)
    expect(await fs.readFile(path.join(guard, own!), 'utf8')).toBe('replacement')
    await fs.rm(guard, { recursive: true })
    const replacement = `${process.pid}-${randomUUID()}.owner`
    await withWriteResources([resource], async lease => {
      await fs.unlink(path.join(guard, `${lease.owner.pid}-${lease.owner.token}.owner`))
      await fs.writeFile(path.join(guard, replacement), 'replacement')
    })
    expect(await fs.readdir(guard)).toEqual([replacement])
  })

  it('continues releasing other guards after a release failure', async () => {
    const a = path.join(root, 'a')
    const b = path.join(root, 'b')
    const unlink = fs.unlink.bind(fs)
    await expect(withWriteResources([a, b], async () => {
      vi.spyOn(fs, 'unlink').mockImplementation(async target => {
        if (String(target).startsWith(writeResourceGuardPath(b))) throw new Error('release failure')
        await unlink(target)
      })
    })).rejects.toThrow('release failure')
    vi.restoreAllMocks()
    await expect(withWriteResources([a], async () => 'released')).resolves.toBe('released')
    expect(await fs.readdir(root)).toEqual([path.basename(writeResourceGuardPath(b))])
  })

  it('rejects invalid timing controls without acquiring resources', async () => {
    for (const control of [{ timeoutMs: -1 }, { timeoutMs: Infinity }, { pollIntervalMs: 0 }, { pollIntervalMs: NaN }]) {
      await expect(withWriteResources([path.join(root, 'a')], async () => {}, control)).rejects.toBeInstanceOf(RangeError)
    }
    expect(await fs.readdir(root)).toEqual([])
  })
})

it('checks scope and on-disk ownership for an existing lease', async () => {
  const file = path.join(root, 'data.json')
  const other = path.join(root, 'other.json')
  const lease = await withWriteResources([file], async active => {
    await expect(assertWriteLease(active, [file])).resolves.toBeUndefined()
    await expect(assertWriteLease(active, [other])).rejects.toMatchObject({ code: 'LOCK_CONTENDED', resources: [other],
      message: `Write lease is inactive or does not cover required resources: ${other}` })
    await expect(assertWriteLease(active, [file, other])).rejects.toMatchObject({
      resources: [file, other], message: expect.stringContaining('does not cover required resources'),
    })
    const guard = writeResourceGuardPath(file)
    const ownerFile = path.join(guard, `${active.owner.pid}-${active.owner.token}.owner`)
    const record = await fs.readFile(ownerFile)
    const extra = path.join(guard, 'other.owner')
    await fs.writeFile(extra, '')
    await expect(assertWriteLease(active, [file])).rejects.toMatchObject({ message: `Write lease ownership changed: ${file}` })
    await fs.unlink(extra)
    await fs.rename(ownerFile, extra)
    await expect(assertWriteLease(active, [file])).rejects.toMatchObject({ message: `Write lease ownership changed: ${file}` })
    await fs.rename(extra, ownerFile)
    vi.spyOn(fs, 'readFile').mockRejectedValueOnce(Object.assign(new Error('Read failed'), { code: 'EIO' }))
    await expect(assertWriteLease(active, [file])).rejects.toMatchObject({ message: `Write lease guard is unavailable: ${file}` })
    await fs.writeFile(ownerFile, '{}')
    await expect(assertWriteLease(active, [file])).rejects.toMatchObject({ code: 'LOCK_CONTENDED', resources: [file], message: `Write lease ownership changed: ${file}` })
    await fs.writeFile(ownerFile, record)
    return active
  })
  await expect(assertWriteLease(lease, [file])).rejects.toMatchObject({ message: `Write lease is inactive or does not cover required resources: ${file}` })
  await expect(assertWriteLease(lease, [])).rejects.toMatchObject({ code: 'LOCK_CONTENDED', resources: [] })
})

it('requires the exact PID, token and filename before reclaiming a lock', async () => {
  const resource = path.join(root, 'output.json')
  const guard = writeResourceGuardPath(resource)
  const token = randomUUID()
  const record = { pid: 42, token, startedAt: '2020-01-01T00:00:00Z' }
  const filename = `42-${token}.owner`
  const fixtures = [
    [filename, { ...record, token: randomUUID() }],
    [filename, { ...record, pid: 41 }],
    [filename, { token, pid: 42 }],
    [`042-${token}.owner`, record],
    [`0-${token}.owner`, { ...record, pid: 0 }],
    [`42-${token}.owner.bak`, record],
    [`42-${token}.xowner`, record],
    [`extra-${filename}`, record],
    [`42-${token.replaceAll('-', '')}.owner`, record],
  ] as const
  const probe = vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('Missing'), { code: 'ESRCH' }) })
  await fs.mkdir(guard)
  for (const [name, owner] of fixtures) {
    const file = path.join(guard, name)
    const bytes = JSON.stringify(owner)
    await fs.writeFile(file, bytes)
    await expect(withWriteResources([resource], async () => 'acquired', { timeoutMs: 0 })).rejects.toMatchObject({ code: 'LOCK_CONTENDED' })
    expect(await fs.readFile(file, 'utf8')).toBe(bytes)
    await fs.unlink(file)
  }
  expect(probe).not.toHaveBeenCalled()
})
