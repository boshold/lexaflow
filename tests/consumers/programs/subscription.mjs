import assert from 'node:assert/strict'
import { existsSync, realpathSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'

const [format, provider] = process.argv.slice(2)
assert.ok(format === 'esm' || format === 'cjs')
assert.ok(provider === 'claude-code' || provider === 'codex')
const require = createRequire(import.meta.url)
const libraryEntry = require.resolve('@bosdev/lexaflow-library')
const library = format === 'cjs'
  ? require('@bosdev/lexaflow-library')
  : await import('@bosdev/lexaflow-library')
let fixtureRoot = process.cwd()
while (!existsSync(join(fixtureRoot, 'node_modules/@bosdev/lexaflow-library'))) {
  const parent = dirname(fixtureRoot)
  assert.notEqual(parent, fixtureRoot, 'installed consumer workspace was not found')
  fixtureRoot = parent
}
fixtureRoot = realpathSync(fixtureRoot)
function insideFixture(path) {
  const resolved = realpathSync(path)
  const child = relative(fixtureRoot, resolved)
  assert.ok(child !== '..' && !child.startsWith('../') && !isAbsolute(child), 'stub escaped the installed fixture')
  return resolved
}
const installedRequire = createRequire(libraryEntry)
const sdkName = provider === 'claude-code' ? '@anthropic-ai/claude-agent-sdk' : '@openai/codex-sdk'
const sdkPath = insideFixture(installedRequire.resolve(sdkName))
const sdk = await import(pathToFileURL(sdkPath).href)
assert.equal(sdk.consumerStub.name, sdkName)
assert.equal(sdk.consumerStub.version, provider === 'claude-code' ? '0.3.322' : '0.167.2')
assert.equal(insideFixture(sdk.consumerStub.path), sdkPath)
const stubPaths = { [sdkName]: sdkPath }
if (provider === 'codex') {
  stubPaths['@openai/codex'] = insideFixture(createRequire(sdkPath).resolve('@openai/codex/bin/codex.js'))
  assert.equal(typeof process.env.CODEX_HOME, 'string')
  const authRelative = relative(fixtureRoot, process.env.CODEX_HOME)
  assert.ok(authRelative !== '..' && !authRelative.startsWith('../') && !isAbsolute(authRelative), 'auth home escaped the installed fixture')
  await mkdir(process.env.CODEX_HOME, { recursive: true })
  insideFixture(process.env.CODEX_HOME)
  await writeFile(join(process.env.CODEX_HOME, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', consumerStub: true }), { mode: 0o600 })
}

await writeFile('source.json', JSON.stringify({
  greeting: { $value: 'Hello friend', $context: 'Friendly greeting in a demo application' },
}))
// Load this module format's tokenizer before the controlled translation deadline.
const warmupAdapter = library.resolveAdapter('ai', library.LexaflowConfigSchema.parse({
  sourceLocale: 'en', targetLocales: ['de'], sourceFiles: ['source.json'], outputFormat: 'vue-i18n',
  ai: { provider, review: false },
}))
const beforeWarmup = sdk.getConsumerStubState()
assert.equal(typeof warmupAdapter.estimate, 'function')
await warmupAdapter.estimate({ sourceLocale: 'en', targetLocale: 'de', texts: [{ id: 'warmup', key: 'warmup', value: 'Hello' }] })
assert.deepEqual(sdk.getConsumerStubState(), beforeWarmup)
const engine = library.createEngine({
  sourceLocale: 'en', targetLocales: ['de'], sourceFiles: ['source.json'],
  outputDir: 'out', outputFormat: 'vue-i18n', lockFile: 'state.lock', adapter: 'ai',
  translation: { mode: 'missing', retries: 0 },
  ai: { provider, review: false },
}, { cwd: process.cwd() })
const result = await engine.translate({ mode: 'missing', deadlineAt: Date.now() + 10_000 })
assert.equal(result.translated, 1)
assert.equal(result.pending, 0)
assert.equal(result.failed, 0)
assert.deepEqual(result.errors, [])
assert.equal(result.usage.total.requests, 1, JSON.stringify({ usage: result.usage.total, stubState: sdk.getConsumerStubState() }))
assert.equal(result.usage.total.billing, 'subscription')
assert.equal(result.usage.total.costUsd, 0)
assert.ok(result.usage.total.inputTokens > 0)
assert.ok(result.usage.total.outputTokens > 0)
const output = JSON.parse(await readFile('out/de.json', 'utf8'))
assert.deepEqual(output, { greeting: 'Hallo Freund' })
const lockBytes = await readFile('state.lock', 'utf8')
const lock = library.parseLock(lockBytes, 'state.lock')
assert.equal(lock.version, 8)
assert.equal(Object.keys(lock.groups).length, 1)
assert.equal(lock.groups[library.createGroupId('source', ['greeting'])].targets.de.origin, 'machine')
const before = sdk.getConsumerStubState()
assert.equal(before.generations, 1)
if (provider === 'codex') assert.equal(before.nativeEvents, 4)
const rerun = await engine.translate({ mode: 'missing' })
assert.equal(rerun.translated, 0)
assert.equal(rerun.pending, 0)
assert.equal(rerun.failed, 0)
assert.deepEqual(sdk.getConsumerStubState(), before)
assert.equal(await readFile('state.lock', 'utf8'), lockBytes)
assert.deepEqual(JSON.parse(await readFile('out/de.json', 'utf8')), output)
process.stdout.write(`${JSON.stringify({
  provider, format, translated: result.translated, requests: result.usage.total.requests,
  output, lockVersion: lock.version, stubPaths, stubState: before, usage: result.usage.total,
})}\n`)
