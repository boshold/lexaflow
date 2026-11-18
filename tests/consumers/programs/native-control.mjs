import assert from 'node:assert/strict'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'

const [engineFormat, adapterFormat, mode, controlFile] = process.argv.slice(2)
assert.ok(engineFormat === 'esm' || engineFormat === 'cjs')
assert.ok(adapterFormat === 'esm' || adapterFormat === 'cjs')
assert.ok(mode === 'cancel' || mode === 'deadline')
const require = createRequire(import.meta.url)
const esm = await import('@bosdev/lexaflow-library')
const cjs = require('@bosdev/lexaflow-library')
esm.setLogLevel(-999)
cjs.setLogLevel(-999)
const engineLibrary = engineFormat === 'esm' ? esm : cjs
const adapterLibrary = adapterFormat === 'esm' ? esm : cjs
const cwd = process.cwd()
await writeFile(controlFile, JSON.stringify({ root: cwd }))
await mkdir(process.env.CODEX_HOME, { recursive: true })
await writeFile(join(process.env.CODEX_HOME, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', synthetic: true }), { mode: 0o600 })
await writeFile('source.json', JSON.stringify({ greeting: 'Hello friend' }))
const config = adapterLibrary.LexaflowConfigSchema.parse({
  sourceLocale: 'en', targetLocales: ['de', 'fr'], sourceFiles: ['source.json'], outputDir: 'out',
  outputFormat: 'vue-i18n', lockFile: 'state.lock', adapter: 'ai',
  translation: { retries: 0 }, ai: { provider: 'codex', review: false },
})
// Each module format owns a tokenizer cache; warm both before starting the deadline.
for (const library of [esm, cjs]) {
  const warmupAdapter = library.resolveAdapter('ai', config)
  assert.equal(typeof warmupAdapter.estimate, 'function')
  await warmupAdapter.estimate({ sourceLocale: 'en', targetLocale: 'de', texts: [{ id: 'warmup', key: 'warmup', value: 'Hello' }] })
}
const adapter = adapterLibrary.resolveAdapter('ai', config)
const requestDeadlines = []
const translateBatch = adapter.translateBatch.bind(adapter)
adapter.translateBatch = request => { requestDeadlines.push(request.deadlineAt); return translateBatch(request) }
const engine = engineLibrary.createEngine({ ...config, adapter }, { cwd })
const alive = pid => {
  try { process.kill(pid, 0); return true }
  catch (error) { if (error.code === 'ESRCH') return false; throw error }
}
const until = async (condition, timeoutMs = 3_500) => {
  const deadlineAt = Date.now() + timeoutMs
  while (!(await condition())) {
    if (Date.now() >= deadlineAt) throw new Error('Native consumer condition timed out')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}
const waitFile = async name => {
  let value
  await until(async () => {
    try { value = JSON.parse(await readFile(join(cwd, name), 'utf8')); return true }
    catch (error) { if (error.code === 'ENOENT') return false; throw error }
  })
  return value
}
const bridges = async () => {
  const children = (await readFile(`/proc/${process.pid}/task/${process.pid}/children`, 'utf8')).trim().split(/\s+/).filter(Boolean).map(Number)
  const result = []
  for (const pid of children) {
    try { if ((await readFile(`/proc/${pid}/cmdline`, 'utf8')).includes('codex-bridge.cjs')) result.push(pid) }
    catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error }
  }
  return result
}
const pids = new Set()
const remember = async values => {
  for (const pid of values) { assert.ok(Number.isSafeInteger(pid) && pid > 0); pids.add(pid) }
  await writeFile('owned-pids.json', JSON.stringify([...pids]))
}
const controller = new AbortController()
const deadlineAt = Date.now() + 4_000
let pending
let observation
let emergencyCleanupUsed = false
try {
  pending = engine.translate({ mode: 'missing', signal: controller.signal, deadlineAt, shutdownTimeoutMs: 600 }).then(result => ({ result }), error => ({ error }))
  const first = await waitFile('native-1.json')
  const firstBridges = await bridges()
  assert.equal(firstBridges.length, 1)
  const login = await waitFile('login-pid.json')
  await remember([login.pid, first.pid, ...firstBridges])
  await writeFile('release-first', 'ready')
  const second = await waitFile('native-2.json')
  const secondBridges = await bridges()
  assert.equal(secondBridges.length, 1)
  await remember([second.pid, ...secondBridges])
  assert.equal(pids.size, 5)
  assert.ok([first.pid, ...firstBridges, login.pid].every(pid => !alive(pid)))
  assert.ok(alive(second.pid))
  if (mode === 'cancel') controller.abort()
  const triggerAt = Date.now()
  const settled = await pending
  const settledAt = Date.now()
  const survivorsAtSettlement = [...pids].filter(alive)
  observation = {
    engineFormat, adapterFormat, mode, pids: [...pids], survivorsAtSettlement,
    settledAt, deadlineAt, shutdownTimeoutMs: 600, settlementAfterTriggerMs: settledAt - triggerAt,
    settlement: settled.error ? 'rejected' : 'resolved', errorCode: settled.error?.code,
    result: settled.result, requestDeadlines,
  }
  await until(() => [...pids].every(pid => !alive(pid)), 5_000)
  observation.allExitedBeforeEmergencyCleanup = true
  observation.physicalExitLagMs = Date.now() - settledAt
  observation.termObserved = (await readFile('term-2.json', 'utf8')).length > 0
  const result = settled.result
  assert.ok(result)
  assert.equal(result.translated, 1)
  assert.equal(result.pending, 1)
  assert.equal(result.failed, 0)
  assert.equal(result.usage.total.requests, 2)
  assert.equal(result.usage.total.inputTokens, null)
  assert.equal(result.usage.total.outputTokens, null)
  assert.equal(result.usage.total.costUsd, 0)
  assert.equal(result.usage.total.paidEquivalentUsd, null)
  assert.equal(result.usage.total.billing, 'subscription')
  assert.equal(result.usage.perLocale.de.inputTokens, 7)
  assert.equal(result.usage.perLocale.de.outputTokens, 3)
  assert.equal(result.usage.perLocale.de.cacheReadTokens, 2)
  assert.equal(result.usage.perLocale.fr.requests, 1)
  assert.equal(result.usage.perLocale.fr.inputTokens, null)
  assert.equal(result.usage.perLocale.fr.outputTokens, null)
  assert.ok(requestDeadlines.length === 2 && requestDeadlines.every(value => value === deadlineAt))
  assert.equal(mode === 'cancel' ? result.cancelled : result.deadlineExceeded, true)
  assert.deepEqual(JSON.parse(await readFile('out/de.json', 'utf8')), { greeting: 'Hallo Freund' })
  await assert.rejects(stat('out/fr.json'), { code: 'ENOENT' })
  const lockBytes = await readFile('state.lock', 'utf8')
  const lock = engineLibrary.parseLock(lockBytes, 'state.lock')
  const group = lock.groups[engineLibrary.createGroupId('source', ['greeting'])]
  assert.equal(group.targets.de.origin, 'machine')
  assert.equal(group.targets.fr, undefined)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(await readFile('state.lock', 'utf8'), lockBytes)
  assert.equal(requestDeadlines.length, 2)
  observation.durableReceiptPreserved = true
  observation.noLateDispatchOrMutation = true
} finally {
  controller.abort()
  for (const pid of pids) {
    if (alive(pid)) { emergencyCleanupUsed = true; process.kill(pid, 'SIGKILL') }
    await until(() => !alive(pid))
  }
  if (pending !== undefined) await pending
}
assert.ok(observation)
console.log(JSON.stringify({ ...observation, emergencyCleanupUsed }))
