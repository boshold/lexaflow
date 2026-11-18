import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createEngine, ExecutionStoppedError, LexaflowConfigSchema, parseLock, setLogLevel } from '@bosdev/lexaflow-library'

const [name] = process.argv.slice(2)
const root = import.meta.dirname
const sourcePath = join(root, 'source.json')
const lockPath = join(root, 'state.lock')
const outputPath = join(root, 'out/en.json')
const initialListeners = ['SIGINT', 'SIGTERM'].map(signal => process.listenerCount(signal))
const log = []
for (const stream of [process.stdout, process.stderr]) {
  const original = stream.write
  stream.write = function (...args) { log.push(String(args[0])); return Reflect.apply(original, this, args) }
}
setLogLevel(4)
const deferred = () => {
  let resolve
  const promise = new Promise(accept => { resolve = accept })
  return { promise, resolve }
}
async function poll(read, label, timeout = 10_000) {
  const end = Date.now() + timeout
  while (true) {
    const value = await read()
    if (value) return value
    assert.ok(Date.now() < end, `${label}: ${log.join('')}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}
const reports = () => log.join('').match(/Translated \d+, skipped \d+, failed \d+/g) ?? []
const fileEvents = () => log.join('').match(/File (?:changed|added|removed):/g) ?? []
const json = async path => JSON.parse(await readFile(path, 'utf8'))
const exists = async path => { try { await readFile(path); return true } catch (error) { if (error.code === 'ENOENT') return false; throw error } }
await mkdir(join(root, 'out'), { recursive: true })
await writeFile(sourcePath, JSON.stringify({ hello: 'Hallo' }))
let calls = 0
let active = 0
let maximumActive = 0
let readiness = 0
let handler = async request => ({ translations: request.texts.map(text => ({ id: text.id, translatedValue: `English ${text.value}` })), usage: { requests: 1, inputTokens: 7, outputTokens: 3, costUsd: null, paidEquivalentUsd: null, model: 'controlled-watch' } })
const adapter = {
  name: 'installed-watch-barrier', capabilities: { usage: true }, validateConfig() {},
  async checkStatus() { readiness++; return { available: true } },
  async translateBatch(request) {
    calls++; active++; maximumActive = Math.max(maximumActive, active)
    try { return await handler(request) } finally { active-- }
  },
}
const config = LexaflowConfigSchema.parse({ sourceLocale: 'de', targetLocales: name === 'partial-cancel' ? ['en', 'fr'] : ['en'], sourceFiles: ['source.json'], outputDir: 'out', outputFormat: 'vue-i18n', lockFile: 'state.lock', adapter, watch: { debounce: 100 }, translation: { retries: 0 } })
const engine = createEngine(config, { cwd: root })
let session
let closedCount = 0
let closedFailure
async function start(options = {}) {
  session = await engine.watch(options)
  void session.closed.then(() => { closedCount++ }, error => { closedCount++; closedFailure = error })
  return session
}
async function edit(value) {
  const before = fileEvents().length
  await writeFile(sourcePath, JSON.stringify(value))
  await poll(() => fileEvents().length > before, 'source event observed')
}
async function reported(before = reports().length) { await poll(() => reports().length > before, 'completed watch cycle') }
const evidence = { name, publicApi: 'engine.watch', requests: 0 }
try {
  if (name === 'startup') {
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(engine.watch({ signal: controller.signal }), { code: 'CANCELLED' })
    await engine.stopWatch()
    const pending = engine.watch()
    const stopped = engine.stopWatch()
    await assert.rejects(pending, { code: 'CANCELLED' })
    await stopped
    await start()
    assert.equal(calls, 0)
    assert.equal(readiness, 0)
  } else if (name === 'coalesce') {
    const first = engine.watch({ mode: 'missing' })
    const second = engine.watch({ mode: 'incremental' })
    session = await first
    assert.equal(await second, session)
    await session.stop()
    await start({ mode: 'missing' })
    assert.equal(calls, 0)
    assert.equal(readiness, 0)
    await edit({ hello: 'First' })
    await edit({ hello: 'Second' })
    await edit({ hello: 'Final' })
    await reported(0)
    assert.equal(calls, 1)
    assert.deepEqual(await json(outputPath), { hello: 'English Final' })
    await Promise.all([session.stop(), engine.stopWatch(), session.stop()])
    await session.closed
    assert.equal(closedCount, 1)
    await start()
    await edit({ hello: 'Restarted', added: 'New' })
    await reported(1)
    assert.equal(calls, 2)
  } else if (name === 'serialized-source-conflict') {
    const entered = deferred()
    const release = deferred()
    const secondEntered = deferred()
    const secondRelease = deferred()
    const normal = handler
    handler = async request => {
      if (calls === 1) { entered.resolve(); await release.promise }
      else { secondEntered.resolve(); await secondRelease.promise }
      return await normal(request)
    }
    await start()
    await edit({ hello: 'Obsolete' })
    await entered.promise
    await edit({ hello: 'Current', added: 'Added' })
    assert.equal(calls, 1)
    assert.equal(await exists(outputPath), false)
    release.resolve()
    await secondEntered.promise
    assert.equal(await exists(outputPath), false, 'obsolete source never commits target output')
    assert.deepEqual(await exists(lockPath) ? parseLock(await readFile(lockPath, 'utf8'), lockPath).groups : {}, {}, 'failed source CAS invents no target baseline')
    secondRelease.resolve()
    await poll(async () => (await exists(outputPath)) && (await json(outputPath)).added === 'English Added', 'queued newest source commit')
    await reported(1)
    assert.equal(maximumActive, 1)
    assert.equal(calls, 2)
    assert.deepEqual(await json(outputPath), { hello: 'English Current', added: 'English Added' })
    assert.match(log.join(''), /failed 1/)
  } else if (name === 'output-conflict') {
    await engine.translate()
    const before = parseLock(await readFile(lockPath, 'utf8'), lockPath)
    const entered = deferred()
    const release = deferred()
    const normal = handler
    handler = async request => { entered.resolve(); await release.promise; return await normal(request) }
    await start()
    await edit({ hello: 'Updated' })
    await entered.promise
    await writeFile(outputPath, '{"hello":"Human edit","unrelated":"Keep"}\n')
    release.resolve()
    await reported(0)
    assert.deepEqual(await json(outputPath), { hello: 'Human edit', unrelated: 'Keep' })
    const after = parseLock(await readFile(lockPath, 'utf8'), lockPath)
    assert.deepEqual(after.groups, before.groups)
    assert.ok(after.revision >= before.revision, 'source-only transaction may advance revision without accepting target')
    assert.match(log.join(''), /failed 1/)
  } else if (name === 'arrays') {
    const normal = handler
    handler = async request => ({ ...(await normal(request)), translations: request.texts.filter(text => text.key !== 'rows.1').map(text => ({ id: text.id, translatedValue: `English ${text.value}` })) })
    await start()
    await edit({ rows: ['First', 'Second'], hello: 'Sibling' })
    await reported(0)
    assert.deepEqual(await json(outputPath), { hello: 'English Sibling' })
    const lock = parseLock(await readFile(lockPath, 'utf8'), lockPath)
    assert.equal(Object.keys(lock.groups).length, 1)
    handler = normal
    await edit({ rows: ['First', 'Second'], hello: 'Sibling changed' })
    await reported(1)
    assert.deepEqual(await json(outputPath), { rows: ['English First', 'English Second'], hello: 'English Sibling changed' })
  } else if (name === 'debounce-stop') {
    await start()
    await edit({ hello: 'Queued' })
    await Promise.all([session.stop(), session.stop(), engine.stopWatch()])
    assert.equal(calls, 0)
    assert.equal(await exists(outputPath), false)
    assert.equal(await exists(lockPath), false)
  } else if (name === 'partial-cancel') {
    const entered = deferred()
    const normal = handler
    let aborted = 0
    handler = async request => {
      if (request.targetLocale === 'en') return await normal(request)
      entered.resolve()
      return await new Promise((resolve, reject) => {
        const abort = () => { aborted++; reject(new ExecutionStoppedError('CANCELLED')) }
        if (request.signal.aborted) abort()
        else request.signal.addEventListener('abort', abort, { once: true })
      })
    }
    await start({ shutdownTimeoutMs: 600 })
    await edit({ hello: 'Changed' })
    await entered.promise
    await Promise.all([session.stop(), engine.stopWatch()])
    assert.equal(calls, 2)
    assert.equal(aborted, 1)
    assert.deepEqual(await json(outputPath), { hello: 'English Changed' })
    assert.equal(await exists(join(root, 'out/fr.json')), false)
    const lock = parseLock(await readFile(lockPath, 'utf8'), lockPath)
    assert.equal(Object.keys(lock.groups).length, 1)
    assert.ok(Object.values(lock.groups)[0].targets.en)
    assert.equal(Object.values(lock.groups)[0].targets.fr, undefined)
    assert.match(log.join(''), /Translated 1, skipped 0, failed 0, usage 1 requests, 7 input \/ 3 output tokens/)
  } else if (name === 'cancel' || name === 'deadline') {
    const entered = deferred()
    let aborted = 0
    handler = async request => {
      entered.resolve()
      return await new Promise((resolve, reject) => {
        const abort = () => { aborted++; reject(new ExecutionStoppedError(name === 'deadline' ? 'DEADLINE_EXCEEDED' : 'CANCELLED')) }
        if (request.signal.aborted) abort()
        else request.signal.addEventListener('abort', abort, { once: true })
      })
    }
    const startedAt = Date.now()
    const deadlineAt = startedAt + 1400
    await start({ ...(name === 'deadline' ? { deadlineAt } : {}), shutdownTimeoutMs: 600 })
    await edit({ hello: 'Pending' })
    await entered.promise
    await edit({ hello: 'Queued after pending' })
    if (name === 'cancel') await session.stop()
    else await assert.rejects(session.closed, { code: 'DEADLINE_EXCEEDED' })
    await poll(() => closedCount === 1, 'single closed settlement')
    assert.equal(aborted, 1)
    assert.equal(calls, 1)
    assert.equal(active, 0)
    assert.equal(await exists(outputPath), false)
    assert.equal(await exists(lockPath), false)
    if (name === 'deadline') {
      assert.equal(closedFailure.code, 'DEADLINE_EXCEEDED')
      assert.ok(Date.now() < deadlineAt + 700, 'original watch deadline was retained')
    }
    evidence.elapsedMs = Date.now() - startedAt
  } else if (name === 'malformed-recovery') {
    await start()
    const events = fileEvents().length
    await writeFile(sourcePath, '{invalid')
    await poll(() => fileEvents().length > events, 'invalid edit observed')
    await poll(() => log.join('').includes('SOURCE_INVALID'), 'recoverable background error')
    assert.equal(calls, 0)
    assert.equal(await exists(lockPath), false)
    await edit({ hello: 'Repaired' })
    await reported(0)
    assert.deepEqual(await json(outputPath), { hello: 'English Repaired' })
    assert.equal(closedCount, 0)
  } else if (name === 'background-fatal') {
    await engine.translate()
    const before = await readFile(outputPath, 'utf8')
    const corrupted = '{"version":99,"revision":0,"groups":{}}\n'
    await start()
    await writeFile(lockPath, corrupted)
    await edit({ hello: 'Must not commit' })
    await assert.rejects(session.closed, { code: 'LOCK_UNSUPPORTED_VERSION' })
    await poll(() => closedCount === 1, 'single rejected closed settlement')
    await assert.rejects(session.stop(), error => error === closedFailure)
    assert.equal(calls, 1, 'background lock error dispatches no request')
    assert.equal(await readFile(outputPath, 'utf8'), before)
    assert.equal(await readFile(lockPath, 'utf8'), corrupted)
  } else throw new Error(`Unknown watch scenario: ${name}`)
} finally {
  await session?.stop().catch(error => { if (name !== 'deadline' && name !== 'background-fatal') throw error })
  await engine.stopWatch().catch(error => { if (name !== 'deadline' && name !== 'background-fatal') throw error })
}
assert.equal(active, 0)
assert.deepEqual(['SIGINT', 'SIGTERM'].map(signal => process.listenerCount(signal)), initialListeners)
Object.assign(evidence, { requests: calls, maximumActive, readiness, closedCount, reports: reports(), output: await exists(outputPath) ? await json(outputPath) : null, lock: await exists(lockPath) ? await json(lockPath) : null })
await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2))
console.log(`WATCH_RESULT=${JSON.stringify({ name, requests: calls, maximumActive, active, closedCount })}`)
