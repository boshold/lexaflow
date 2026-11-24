import { spawn, spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Writable } from 'node:stream'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { AiAdapter, AiConfigSchema, createLoadedEngine, loadLexaflowConfigWithSources, parseLock } from '@bosdev/lexaflow-library'
import type { GroupExecutionControl, TranslateBatchRequest, TranslationAdapter } from '@bosdev/lexaflow-library'
import { createProgram } from '../../src/cli/index.js'
import { createJsonReporter, runReportedCommand } from '../../src/cli/json-reporter.js'
import type { GroupedCommandDependencies } from '../../src/cli/grouped-commands.js'

beforeAll(async () => {
  const adapter = new AiAdapter(AiConfigSchema.parse({ provider: 'google', apiKey: 'not-a-real-key', review: false }), { mode: 'incremental', humanEdits: 'preserve', concurrency: 1, retries: 0, failureMode: 'continue' })
  await adapter.estimate({ sourceLocale: 'en', targetLocale: 'de', texts: [{ id: 'warmup', key: 'warmup', value: 'Hello' }] })
}, 30_000)

const dirs: string[] = []
afterEach(async () => { vi.unstubAllEnvs(); for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }) })
async function fixture() {
  const cwd = await mkdtemp(resolve('.public-cli-')); dirs.push(cwd)
  await writeFile(join(cwd, 'source.json'), JSON.stringify({ title: 'Open settings', list: ['First item', 'Second item'] }))
  await writeFile(join(cwd, 'lexaflow.config.json'), JSON.stringify({ sourceLocale: 'en', targetLocales: ['de', 'fr'], sourceFiles: ['source.json'], outputFormat: 'vue-i18n', outputDir: 'out', adapter: 'ai', ai: { provider: 'openai' } }))
  const adapter: TranslationAdapter = {
    name: 'offline', checkStatus: vi.fn(async () => ({ available: true })), validateConfig: vi.fn(),
    translateBatch: vi.fn<TranslationAdapter['translateBatch']>(async request => ({ translations: request.texts.map(text => ({ id: text.id, translatedValue: text.value })) })),
    review: vi.fn<NonNullable<TranslationAdapter['review']>>(async request => ({ corrections: [], confirmedIds: request.texts.map(text => text.id), failed: 0, dropped: 0, notSent: 0 })),
  }
  const engineFactory: GroupedCommandDependencies['engineFactory'] = async request => {
    const loaded = await loadLexaflowConfigWithSources({ cwd: request.cwd, configFile: request.config, requireAiProvider: false })
    return { engine: createLoadedEngine({ ...loaded, config: { ...loaded.config, adapter }, createAdapter: async () => adapter }), sourceLocale: loaded.config.sourceLocale }
  }
  async function run(args: string[], realFactory = false, executionControl?: GroupExecutionControl) {
    let stdout = ''
    let stderr = ''
    const reporter = createJsonReporter({ json: true, stdout: new Writable({ write(chunk: Buffer, _encoding, done) { stdout += chunk.toString(); done() } }), stderr: new Writable({ write(chunk: Buffer, _encoding, done) { stderr += chunk.toString(); done() } }) })
    const runtime = createProgram({ cwd, reporter, dependencies: realFactory ? undefined : { engineFactory }, executionControl })
    const code = await runReportedCommand(runtime.program, args, reporter, runtime.actionExit)
    expect(stdout.trim().split('\n')).toHaveLength(1)
    return { code, json: JSON.parse(stdout), stderr }
  }
  return { cwd, adapter, run, read: async (file: string) => JSON.parse(await readFile(join(cwd, file), 'utf8')) }
}

describe('actual public CLI and engine cutover', () => {
  it.each(['json', 'yaml', 'ts'])('reports misspelled %s options and their local override file', async extension => {
    const f = await fixture()
    const file = join(f.cwd, `shared.${extension}`)
    const local = join(f.cwd, 'lexaflow.config.local.json')
    const config = { sourceFiles: ['source.json'], targetLocales: ['de'], outputFormat: 'vue-i18n', outputDri: '$LEXAFLOW_UNKNOWN_CONFIG_KEY_UNUSED' }
    const content = extension === 'ts' ? `export default ${JSON.stringify(config)}` : extension === 'yaml'
      ? 'sourceFiles: [source.json]\ntargetLocales: [de]\noutputFormat: vue-i18n\noutputDri: $LEXAFLOW_UNKNOWN_CONFIG_KEY_UNUSED\n' : JSON.stringify(config)
    await writeFile(file, content)
    await writeFile(local, JSON.stringify({ ai: { providers: { anthropic: { apiKee: 'other-secret-value' } },
      glossary: { 'de-DE': { outputDri: 'term' } } } }))
    const issues = [
      { rule: 'CONFIG_UNKNOWN_KEY', key: 'outputDri', file, message: 'Unknown config key. Did you mean "outputDir"?' },
      { rule: 'CONFIG_UNKNOWN_KEY', key: 'ai.providers.anthropic.apiKee', file: local, message: 'Unknown config key. Did you mean "apiKey"?' },
    ]
    const validate = ['validate', '--json', '--config', file]
    const warnings = await f.run(validate, true)
    expect(warnings).toMatchObject({ code: 0, json: { isValid: true, errors: [], warnings: issues } })
    const strict = await f.run([...validate, '--strict'], true)
    expect(strict).toMatchObject({ code: 2, json: { isValid: false, errors: issues, warnings: [] } })
    expect(JSON.stringify([warnings, strict])).not.toContain('secret-value')
    expect((await f.run(['status', '--json', '--config', file], true)).stderr).toContain('outputDri')
  })
  it.each([
    { reviewMeaning: undefined, requests: 2 },
    { reviewMeaning: false, requests: 2 },
    { reviewMeaning: true, requests: 3 },
  ])('applies reviewMeaning=$reviewMeaning in the loaded config', async ({ reviewMeaning, requests }) => {
    const f = await fixture()
    await writeFile(join(f.cwd, 'source.json'), JSON.stringify({ booking: 'Book before 09:15.' }))
    const file = join(f.cwd, 'team.json')
    await writeFile(file, JSON.stringify({ sourceLocale: 'en', targetLocales: ['de'], sourceFiles: ['source.json'],
      outputFormat: 'vue-i18n', outputDir: 'out', adapter: 'ai', ai: { provider: 'openai', reviewMeaning },
      translation: { retries: 0 } }))
    expect(await f.run(['validate', '--strict', '--config', file, '--json'], true)).toMatchObject({ code: 0, json: { errors: [], warnings: [] } })
    expect(await f.run(['translate', '--dry', '--config', file, '--json'], true)).toMatchObject({
      code: 0, json: { pending: 1, estimate: { total: { requests } } },
    })
  })
  it.each([
    { args: ['translate', '--check'], locales: 'typo' },
    { args: ['translate', '--dry'], locales: 'de,typo' },
    { args: ['translate'], locales: 'de,typo' },
  ])('rejects unknown targets in $args before processing $locales', async ({ args, locales }) => {
    const f = await fixture()
    const result = await f.run([...args, '--locales', locales, '--json'])
    expect(result).toMatchObject({ code: 2, json: { error: { code: 'INVALID_OPTIONS', message: expect.stringContaining('typo') } } })
    expect(f.adapter.translateBatch).not.toHaveBeenCalled()
    await expect(readFile(join(f.cwd, 'out/en.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(join(f.cwd, 'out/de.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
  it('translates, inspects, checks, adopts, reviews and reruns with scoped locales, source emission and arrays', async () => {
    const f = await fixture()
    expect((await f.run(['translate', '--json', '--locales', 'de'])).code).toBe(0)
    expect(await f.read('out/en.json')).toEqual({ title: 'Open settings', list: ['First item', 'Second item'] })
    expect(await f.read('out/de.json')).toEqual({ title: 'Open settings', list: ['First item', 'Second item'] })
    await expect(readFile(join(f.cwd, 'out/fr.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    const status = await f.run(['status', '--json', '--locales', 'de'])
    expect(status.code).toBe(0)
    expect(status.json.locales).toEqual([expect.objectContaining({ locale: 'de', missing: 0, translated: 3 })])
    const qa = await f.run(['qa', '--json', '--locales', 'de'])
    expect(qa.json.findings.some((finding: { check: string }) => finding.check === 'unchanged')).toBe(true)
    await writeFile(join(f.cwd, 'out/de.json'), JSON.stringify({ title: 'Einstellungen öffnen', list: ['First item', 'Second item'] }))
    expect((await f.run(['adopt', '--json', '--locales', 'de'])).code).toBe(0)
    const reviewed = await f.run(['review', '--json', '--locales', 'de', '--checks', 'unchanged'])
    expect(reviewed.code).toBe(0)
    expect(f.adapter.review).toHaveBeenCalled()
    const calls = vi.mocked(f.adapter.translateBatch).mock.calls.length
    expect((await f.run(['translate', '--json', '--locales', 'de'])).code).toBe(0)
    expect(f.adapter.translateBatch).toHaveBeenCalledTimes(calls)
    expect((await f.read('.lexaflow-lock.json')).version).toBe(8)
    expect((await f.read('out/de.json')).list).toEqual(['First item', 'Second item'])
  })
  it('keeps a hand-written locale protected after a source change: translate exits 0 and reports HAND_WRITTEN_OUTDATED', async () => {
    const f = await fixture()
    await writeFile(join(f.cwd, 'lexaflow.config.json'), JSON.stringify({ sourceLocale: 'en', targetLocales: ['de'], handWrittenLocales: ['de'], sourceFiles: ['source.json'], outputFormat: 'vue-i18n', outputDir: 'out', adapter: 'ai', ai: { provider: 'openai' } }))
    await mkdir(join(f.cwd, 'out'))
    await writeFile(join(f.cwd, 'out/de.json'), JSON.stringify({ title: 'Einstellungen öffnen', list: ['Erster Eintrag', 'Zweiter Eintrag'] }))
    expect((await f.run(['adopt', '--json', '--locales', 'de'])).code).toBe(0)
    await writeFile(join(f.cwd, 'source.json'), JSON.stringify({ title: 'Open the settings', list: ['First item', 'Second item'] }))
    const translated = await f.run(['translate', '--json'])
    expect(translated.code).toBe(0)
    expect(translated.json).toMatchObject({ pending: 0, outdatedProtected: 1 })
    expect(translated.json.diagnostics).toContainEqual(expect.objectContaining({ code: 'HAND_WRITTEN_OUTDATED', locale: 'de' }))
    expect(f.adapter.translateBatch).not.toHaveBeenCalled()
    expect(await f.read('out/de.json')).toMatchObject({ title: 'Einstellungen öffnen' })
  })

  it('lists pending keys with their reason in translate --check and status JSON (#90)', async () => {
    const f = await fixture()
    const check = await f.run(['translate', '--check', '--json', '--locales', 'de'])
    expect(check.code).toBe(3)
    expect(check.json.pendingGroups).toContainEqual({ locale: 'de', namespace: 'source', key: 'title', reason: 'missing' })
    const status = await f.run(['status', '--json', '--locales', 'de'])
    expect(status.json.locales[0].pendingGroups).toContainEqual({ locale: 'de', namespace: 'source', key: 'title', reason: 'missing' })
    expect(status.json.locales[0].pendingGroupsOmitted).toBe(0)
  })

  it('keeps legacy CI failures as one normal result and permits a clean rerun', async () => {
    const f = await fixture()
    const first = await f.run(['translate', '--json', '--ci', '--locales', 'de'])
    expect(first.code).toBe(3)
    expect(first.json.translated).toBe(3)
    expect(first.json.error).toBeUndefined()
    const second = await f.run(['translate', '--json', '--ci', '--locales', 'de'])
    expect(second.code).toBe(0)
    expect(second.json.translated).toBe(0)
  })
  it('keeps real executable provider/debug logs on stderr and emits one JSON result', async () => {
    const f = await fixture()
    await writeFile(join(f.cwd, 'custom.mjs'), `import { createLogger } from '@bosdev/lexaflow-library'
const logger = createLogger('offline-probe')
export default {
  sourceLocale: 'en', targetLocales: ['de'], sourceFiles: ['source.json'], outputFormat: 'vue-i18n', outputDir: 'out',
  adapter: { name: 'offline', validateConfig() {}, async checkStatus() { return { available: true } },
    async translateBatch(request) { logger.info('Offline provider progress'); logger.debug('Offline provider debug'); return { translations: request.texts.map(text => ({ id: text.id, translatedValue: text.value })) } }
  }
}`)
    const binary = resolve(import.meta.dirname, '../../dist/bin/lexaflow.js')
    const child = spawnSync(process.execPath, [binary, 'translate', '--config', 'custom.mjs', '--json', '--verbose'], { cwd: f.cwd, encoding: 'utf8' })
    expect(child.error).toBeUndefined()
    expect(child.status, child.stderr).toBe(0)
    expect(child.stdout.trim().split('\n')).toHaveLength(1)
    expect(JSON.parse(child.stdout)).toMatchObject({ translated: 3 })
    expect(child.stderr).toContain('Offline provider progress')
    expect(child.stderr).toContain('Offline provider debug')
  })
  it('handles real SIGINT with one partial result, completed output and no later dispatch', async () => {
    const f = await fixture()
    await writeFile(join(f.cwd, 'cancel.mjs'), `import { appendFile } from 'node:fs/promises'
export default {
  sourceLocale: 'en', targetLocales: ['de', 'fr', 'es'], sourceFiles: ['source.json'], outputFormat: 'vue-i18n', outputDir: 'out',
  adapter: { name: 'offline', validateConfig() {}, async checkStatus() { return { available: true } },
    async translateBatch(request) {
      await appendFile('dispatch.log', request.targetLocale + '\\n')
      if (request.targetLocale === 'fr') {
        const signal = request.signal
        if (!signal) throw new Error('Request control missing')
        console.error('WAITING_FR')
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 60000)
          const stop = () => { clearTimeout(timer); reject(signal.reason) }
          if (signal.aborted) stop()
          else signal.addEventListener('abort', stop, { once: true })
        })
      }
      return { translations: request.texts.map(text => ({ id: text.id, translatedValue: text.value })) }
    }
  }
}`)
    const binary = resolve(import.meta.dirname, '../../dist/bin/lexaflow.js')
    const child = spawn(process.execPath, [binary, 'translate', '--config', 'cancel.mjs', '--json', '--non-interactive'], { cwd: f.cwd, stdio: 'pipe' })
    child.stdin.end()
    let stdout = ''
    let stderr = ''
    const ready = Promise.withResolvers<void>()
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code, signal) => resolve({ code, signal }))
    })
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString() })
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); if (stderr.includes('WAITING_FR')) ready.resolve() })
    void exited.then(() => ready.reject(new Error(`CLI exited before request barrier: ${stderr}`)), error => ready.reject(error))
    const startupTimer = setTimeout(() => ready.reject(new Error(`CLI request barrier timed out: ${stderr}`)), 10_000)
    let shutdownTimer: ReturnType<typeof setTimeout> | undefined
    try {
      await ready.promise
      expect(child.kill('SIGINT')).toBe(true)
      const stopped = await Promise.race([exited, new Promise<never>((_resolve, reject) => {
        shutdownTimer = setTimeout(() => reject(new Error(`CLI shutdown timed out: ${stderr}`)), 5_000)
      })])
      expect(stopped).toEqual({ code: 130, signal: null })
      expect(stdout.trim().split('\n')).toHaveLength(1)
      expect(JSON.parse(stdout)).toMatchObject({ translated: 3, pending: 6, failed: 0, cancelled: true })
      expect(JSON.parse(stdout)).not.toHaveProperty('error')
      expect(stderr).toContain('WAITING_FR')
      expect(await readFile(join(f.cwd, 'dispatch.log'), 'utf8')).toBe('de\nfr\n')
      expect(await f.read('out/de.json')).toEqual({ title: 'Open settings', list: ['First item', 'Second item'] })
      await expect(readFile(join(f.cwd, 'out/fr.json'))).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(readFile(join(f.cwd, 'out/es.json'))).rejects.toMatchObject({ code: 'ENOENT' })
      const lockFile = join(f.cwd, '.lexaflow-lock.json')
      const lock = parseLock(await readFile(lockFile, 'utf8'), lockFile)
      expect(lock.version).toBe(8)
      expect(Object.keys(lock.groups)).toHaveLength(3)
      expect(Object.values(lock.groups).every(group => Object.keys(group.targets).join(',') === 'de')).toBe(true)
    } finally {
      clearTimeout(startupTimer)
      clearTimeout(shutdownTimer)
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await exited.catch(() => undefined)
    }
  }, 20_000)
  it('awaits watch readiness, commits one cycle and naturally exits after cancelling active and queued work', async () => {
    const f = await fixture()
    await writeFile(join(f.cwd, 'watch.mjs'), `import { appendFile } from 'node:fs/promises'
let calls = 0
export default {
  sourceLocale: 'en', targetLocales: ['de'], sourceFiles: ['source.json'], outputFormat: 'vue-i18n', outputDir: 'out', watch: { debounce: 100 },
  adapter: { name: 'offline', validateConfig() {}, async checkStatus() { return { available: true } },
    async translateBatch(request) {
      calls += 1
      await appendFile('watch-dispatch.log', request.targetLocale + '\\n')
      if (calls > 1) {
        const signal = request.signal
        if (!signal) throw new Error('Request control missing')
        console.error('WATCH_REQUEST_BLOCKED')
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 60000)
          const stop = () => { clearTimeout(timer); reject(signal.reason) }
          if (signal.aborted) stop()
          else signal.addEventListener('abort', stop, { once: true })
        })
      }
      return { translations: request.texts.map(text => ({ id: text.id, translatedValue: text.value })) }
    }
  }
}`)
    const binary = resolve(import.meta.dirname, '../../dist/bin/lexaflow.js')
    const child = spawn(process.execPath, [binary, 'translate', '--config', 'watch.mjs', '--watch', '--non-interactive'], { cwd: f.cwd, stdio: 'pipe' })
    child.stdin.end()
    let stdout = ''
    let stderr = ''
    const logs = new Set<() => void>()
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code, signal) => resolve({ code, signal }))
    })
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); for (const notify of logs) notify() })
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); for (const notify of logs) notify() })
    async function waitForLog(marker: string): Promise<void> {
      let timer: ReturnType<typeof setTimeout> | undefined
      const ready = Promise.withResolvers<void>()
      const check = () => { if (stderr.includes(marker) || stdout.includes(marker)) ready.resolve() }
      logs.add(check)
      check()
      void exited.then(() => ready.reject(new Error(`CLI exited before ${marker}: ${stderr}`)), error => ready.reject(error))
      timer = setTimeout(() => ready.reject(new Error(`CLI timed out before ${marker}: stderr=${stderr}, stdout=${stdout}`)), 10_000)
      try { await ready.promise }
      finally { logs.delete(check); clearTimeout(timer) }
    }
    let shutdownTimer: ReturnType<typeof setTimeout> | undefined
    try {
      await waitForLog('Watching for changes...')
      await expect(readFile(join(f.cwd, 'watch-dispatch.log'))).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(readFile(join(f.cwd, 'out/de.json'))).rejects.toMatchObject({ code: 'ENOENT' })
      const firstSource = { title: 'Open settings', list: ['First item', 'Second item'], added: 'New setting' }
      await writeFile(join(f.cwd, 'source.json'), JSON.stringify(firstSource))
      await waitForLog('Translated 4,')
      expect(await f.read('out/de.json')).toEqual(firstSource)
      const outputBeforeStop = await readFile(join(f.cwd, 'out/de.json'), 'utf8')
      const lockBeforeStop = await readFile(join(f.cwd, '.lexaflow-lock.json'), 'utf8')
      await writeFile(join(f.cwd, 'source.json'), JSON.stringify({ ...firstSource, active: 'Waiting setting' }))
      await waitForLog('WATCH_REQUEST_BLOCKED')
      await writeFile(join(f.cwd, 'source.json'), JSON.stringify({ ...firstSource, active: 'Waiting setting', queued: 'Queued setting' }))
      expect(child.kill('SIGINT')).toBe(true)
      const stopped = await Promise.race([exited, new Promise<never>((_resolve, reject) => {
        shutdownTimer = setTimeout(() => reject(new Error(`Watch CLI did not drain naturally: ${stderr}`)), 5_000)
      })])
      expect(stopped).toEqual({ code: 130, signal: null })
      expect(stdout).toContain('Watching for changes...')
      expect(stdout).toContain('Translated 4,')
      expect(stderr.match(/Command cancelled\./g)).toHaveLength(1)
      expect(await readFile(join(f.cwd, 'watch-dispatch.log'), 'utf8')).toBe('de\nde\n')
      await writeFile(join(f.cwd, 'source.json'), JSON.stringify({ afterStop: 'No later writes' }))
      expect(await readFile(join(f.cwd, 'out/de.json'), 'utf8')).toBe(outputBeforeStop)
      expect(await readFile(join(f.cwd, '.lexaflow-lock.json'), 'utf8')).toBe(lockBeforeStop)
      const pid = child.pid
      if (pid === undefined) throw new Error('CLI process did not start')
      expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
    } finally {
      clearTimeout(shutdownTimer)
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await exited.catch(() => undefined)
    }
  }, 25_000)
  it('propagates an absolute deadline through actual routing and reports one stopped result', async () => {
    const f = await fixture()
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    try {
      const deadlineAt = Date.now() + 5_000
      const started = Promise.withResolvers<TranslateBatchRequest>()
      vi.mocked(f.adapter.translateBatch).mockImplementation(async request => {
        started.resolve(request)
        if (request.signal === undefined) throw new Error('Control signal missing')
        const signal = request.signal
        return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
      })
      const running = f.run(['translate', '--json'], false, { deadlineAt })
      const request = await started.promise
      expect(request.deadlineAt).toBe(deadlineAt)
      await vi.advanceTimersByTimeAsync(5_000)
      const result = await running
      expect(result.code).toBe(1)
      expect(result.json).toMatchObject({ translated: 0, pending: 6, failed: 0, deadlineExceeded: true })
      expect(result.json).not.toHaveProperty('error')
      expect(f.adapter.translateBatch).toHaveBeenCalledOnce()
      expect(request.signal?.aborted).toBe(true)
      await expect(readFile(join(f.cwd, 'out/de.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    } finally { vi.useRealTimers() }
  })
  it('rejects legacy state, validates independently, then permits explicit reset adoption', async () => {
    const f = await fixture()
    await writeFile(join(f.cwd, '.lexaflow-lock.json'), '{"version":7,"entries":{}}')
    expect((await f.run(['status', '--json'])).json).toMatchObject({ error: { code: 'LOCK_VERSION_UNSUPPORTED' } })
    expect((await f.run(['validate', '--json'])).code).toBe(0)
    await mkdir(join(f.cwd, 'out'))
    await writeFile(join(f.cwd, 'out/de.json'), '{"title":"Einstellungen öffnen","list":["Erster","Zweiter"]}')
    expect((await f.run(['adopt', '--json', '--reset-lock', '--locales', 'de'])).code).toBe(0)
    expect((await f.read('.lexaflow-lock.json')).version).toBe(8)
  })
  it('runs real provider-free readonly and no-work bindings without keys', async () => {
    const f = await fixture()
    for (const args of [['validate', '--json'], ['status', '--json'], ['qa', '--json'], ['translate', '--json', '--check'], ['translate', '--json', '--dry']]) {
      const result = await f.run(args, true)
      expect(result.json.error).toBeUndefined()
    }
    expect(f.adapter.translateBatch).not.toHaveBeenCalled()
  })
  it('reports malformed, missing and unparsable explicit config with file, field and position', async () => {
    const f = await fixture()
    await writeFile(join(f.cwd, 'bad.json'), '{"targetLocales":false}')
    const bad = await f.run(['status', '--json', '--config', 'bad.json'], true)
    expect(bad.code).toBe(2)
    expect(bad.json).toMatchObject({ error: { code: 'CONFIG_INVALID', message: expect.stringContaining('targetLocales') } })
    const missing = await f.run(['status', '--json', '--config', 'missing.json'], true)
    expect(missing.code).toBe(2)
    expect(missing.json).toEqual({ error: { code: 'CONFIG_NOT_FOUND', message: `Config file does not exist: ${join(f.cwd, 'missing.json')}`, file: join(f.cwd, 'missing.json') } })
    await writeFile(join(f.cwd, 'broken.ts'), 'export default {\n  targetLocales: [\'de\' \'fr\'],\n}\n')
    const broken = await f.run(['status', '--json', '--config', 'broken.ts'], true)
    expect(broken.code).toBe(2)
    expect(broken.json).toMatchObject({ error: { code: 'CONFIG_LOAD_FAILED', file: join(f.cwd, 'broken.ts'), line: 2, message: expect.stringContaining(`${join(f.cwd, 'broken.ts')}:2:`) } })
    expect(f.adapter.translateBatch).not.toHaveBeenCalled()
    expect(f.adapter.checkStatus).not.toHaveBeenCalled()
    expect((await f.run(['translate', '--json', '--watch'])).code).toBe(2)
    expect((await f.run(['translate', '--json', '--unknown'])).code).toBe(2)
  })
  it('imports config-free arrays despite invalid ambient configuration', async () => {
    const f = await fixture()
    vi.stubEnv('LEXAFLOW_CONFIG', 'missing.json')
    await writeFile(join(f.cwd, 'runtime.json'), '{"list":["First","Second"]}')
    const result = await f.run(['import', '--json', '--format', 'vue-i18n', '--input', 'runtime.json', '--output', 'authoring.json'], true)
    expect(result.code).toBe(0)
    expect(await f.read('authoring.json')).toEqual({ list: ['First', 'Second'] })
  })
})
