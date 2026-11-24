import { readFileSync } from 'node:fs'
import type { Command } from 'commander'
import { Writable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createProgram } from '../../src/cli/index.js'
import { resolveConfig } from '@bosdev/lexaflow-library'
import type { GroupExecutionControl } from '@bosdev/lexaflow-library'
import { createJsonReporter, runReportedCommand } from '../../src/cli/json-reporter.js'
import { createFakeGroupEngine, translationResult } from '../helpers/group-engine.js'

function harness(options: { executionControl?: GroupExecutionControl; json?: boolean } = {}) {
  let stdout = ''
  let stderr = ''
  const reporter = createJsonReporter({ json: options.json ?? true,
    stdout: new Writable({ write(chunk: Buffer, _encoding, done) { stdout += chunk.toString(); done() } }),
    stderr: new Writable({ write(chunk: Buffer, _encoding, done) { stderr += chunk.toString(); done() } }),
  })
  const engine = createFakeGroupEngine()
  const engineFactory = vi.fn(async () => ({ engine, sourceLocale: 'en' }))
  const importCatalog = vi.fn(async () => ({ imported: 1, written: true, diagnostics: [] }))
  const runtime = createProgram({ reporter, dependencies: { engineFactory, importCatalog, fileExists: () => true }, ...options })
  return { engine, engineFactory, importCatalog, stdout: () => stdout, json: () => JSON.parse(stdout), lines: () => stdout.trim().split('\n'), stderr: () => stderr,
    run: (args: string[]) => runReportedCommand(runtime.program, args, reporter, runtime.actionExit),
  }
}
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers() })

describe('actual root grouped routing', () => {
  it('keeps watch control alive until its closed promise and asynchronous cleanup complete', async () => {
    const deadlineAt = Date.now() + 60_000
    const test = harness({ json: false, executionControl: { deadlineAt, shutdownTimeoutMs: 300 } })
    const before = process.listenerCount('SIGINT')
    const ready = Promise.withResolvers<GroupExecutionControl>()
    const closed = Promise.withResolvers<void>()
    const stopping = Promise.withResolvers<void>()
    const stopped = Promise.withResolvers<void>()
    const stop = vi.fn(async () => { stopping.resolve(); await stopped.promise })
    vi.mocked(test.engine.watch).mockImplementation(async options => {
      if (options?.signal === undefined) throw new Error('Control signal missing')
      options.signal.addEventListener('abort', () => closed.resolve(), { once: true })
      ready.resolve(options)
      return { closed: closed.promise, stop }
    })
    let finished = false
    const running = test.run(['translate', '--watch', '--mode', 'missing', '--human-edits', 'preserve', '--locales', 'de']).then(code => { finished = true; return code })
    const control = await ready.promise
    expect(control).toMatchObject({ deadlineAt, shutdownTimeoutMs: 300, mode: 'missing', humanEdits: 'preserve', locales: ['de'] })
    // The CLI owns process signals; the library watcher must not install its own handlers.
    expect(control).not.toHaveProperty('handleSignals')
    expect(finished).toBe(false)
    expect(process.listenerCount('SIGINT')).toBe(before + 1)
    process.emit('SIGINT')
    await stopping.promise
    expect(finished).toBe(false)
    expect(control.signal?.aborted).toBe(true)
    expect(process.listenerCount('SIGINT')).toBe(before + 1)
    stopped.resolve()
    expect(await running).toBe(130)
    expect(stop).toHaveBeenCalledOnce()
    expect(test.engine.translate).not.toHaveBeenCalled()
    expect(test.stdout()).toBe('')
    expect(test.stderr()).toBe('CANCELLED: Command cancelled.\n')
    expect(process.listenerCount('SIGINT')).toBe(before)
  })
  it.each(['startup', 'background'] as const)('reports one safe fatal watch %s error and removes control listeners', async failure => {
    const test = harness({ json: false })
    const before = process.listenerCount('SIGINT')
    const ready = Promise.withResolvers<void>()
    const closed = Promise.withResolvers<void>()
    const stop = vi.fn(async () => {})
    vi.mocked(test.engine.watch).mockImplementation(async () => {
      if (failure === 'startup') throw new Error('Private startup path or provider response')
      ready.resolve()
      return { closed: closed.promise, stop }
    })
    const running = test.run(['translate', '--watch'])
    if (failure === 'background') {
      await ready.promise
      closed.reject(new Error('Private background provider response'))
    }
    expect(await running).toBe(1)
    expect(stop).toHaveBeenCalledTimes(failure === 'background' ? 1 : 0)
    expect(test.stdout()).toBe('')
    expect(test.stderr()).toBe('INTERNAL_ERROR: Internal error (Error). Rerun with --verbose for details.\n')
    expect(process.listenerCount('SIGINT')).toBe(before)
  })
  it('keeps the original watch deadline and reports it after session cleanup', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const deadlineAt = Date.now() + 1_000
    const test = harness({ json: false, executionControl: { deadlineAt } })
    const before = process.listenerCount('SIGINT')
    const ready = Promise.withResolvers<void>()
    const closed = Promise.withResolvers<void>()
    const stop = vi.fn(async () => {})
    vi.mocked(test.engine.watch).mockImplementation(async options => {
      expect(options?.deadlineAt).toBe(deadlineAt)
      ready.resolve()
      return { closed: closed.promise, stop }
    })
    const running = test.run(['translate', '--watch'])
    await ready.promise
    await vi.advanceTimersByTimeAsync(1_000)
    closed.resolve()
    expect(await running).toBe(1)
    expect(stop).toHaveBeenCalledOnce()
    expect(test.stderr()).toBe('DEADLINE_EXCEEDED: Command deadline exceeded.\n')
    expect(process.listenerCount('SIGINT')).toBe(before)
    expect(vi.getTimerCount()).toBe(0)
  })
  it('cancels actual translate routing on SIGINT and removes its listener after partial reporting', async () => {
    const test = harness()
    const before = process.listenerCount('SIGINT')
    const started = Promise.withResolvers<AbortSignal>()
    vi.mocked(test.engine.translate).mockImplementation(async options => {
      if (options?.signal === undefined) throw new Error('Control signal missing')
      const signal = options.signal
      started.resolve(signal)
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      return translationResult({ translated: 1, pending: 2, cancelled: true })
    })
    const running = test.run(['translate', '--json'])
    const signal = await started.promise
    expect(process.listenerCount('SIGINT')).toBe(before + 1)
    process.emit('SIGINT')
    expect(await running).toBe(130)
    expect(signal.aborted).toBe(true)
    expect(test.json()).toMatchObject({ translated: 1, pending: 2, cancelled: true })
    expect(test.lines()).toHaveLength(1)
    expect(process.listenerCount('SIGINT')).toBe(before)
  })
  it('propagates configured absolute control to review and removes listeners after failure', async () => {
    const controller = new AbortController()
    const deadlineAt = Date.now() + 60_000
    const test = harness({ executionControl: { signal: controller.signal, deadlineAt } })
    const before = process.listenerCount('SIGINT')
    vi.mocked(test.engine.review).mockImplementation(async options => {
      expect(options?.deadlineAt).toBe(deadlineAt)
      controller.abort()
      expect(options?.signal?.aborted).toBe(true)
      throw Object.assign(new Error('SDK secret must not escape'), { name: 'ExecutionStoppedError', code: 'DEADLINE_EXCEEDED' })
    })
    expect(await test.run(['review', '--json'])).toBe(1)
    expect(test.json()).toEqual({ error: { code: 'DEADLINE_EXCEEDED', message: 'Command deadline exceeded.' } })
    expect(test.lines()).toHaveLength(1)
    expect(process.listenerCount('SIGINT')).toBe(before)
  })
  it('removes the one-shot signal listener when config loading fails', async () => {
    const test = harness()
    const before = process.listenerCount('SIGINT')
    test.engineFactory.mockRejectedValue(new Error('Config failure'))
    expect(await test.run(['translate', '--json'])).toBe(1)
    expect(process.listenerCount('SIGINT')).toBe(before)
    expect(test.lines()).toHaveLength(1)
  })
  it('routes policy, scoped filters, provider and legacy flags through the engine', async () => {
    const test = harness()
    expect(await test.run(['translate', '--json', '--mode', 'incremental', '--human-edits', 'replace', '--locales', 'fr,de', '--keys', 'app.*', '--provider', 'ai', '--ai-provider', 'openai', '--ai-model', 'fake', '--force', '--include-adopted', '--reset-lock', '--prune', '--max-cost', '0.5', '--ci'])).toBe(0)
    expect(test.engine.translate).toHaveBeenCalledWith(expect.objectContaining({ mode: 'incremental', humanEdits: 'replace', locales: ['fr', 'de'], keys: 'app.*', force: true, includeAdopted: true, resetLock: true, prune: true, maxCost: 0.5, ci: false }))
    expect(test.engineFactory).toHaveBeenCalledWith(expect.objectContaining({ provider: 'ai', aiProvider: 'openai', aiModel: 'fake', nonInteractive: true }))
  })
  it.each([
    ['translate', '--json', '--unknown'], ['translate', '--json', '--mode'],
    ['translate', '--json', '--mode', 'wrong'], ['translate', '--json', '--watch'],
    ['translate', '--json', '--mode', 'missing', '--force'], ['adopt', '--json'],
  ])('emits one safe error before engine loading: %j', async (...args) => {
    const test = harness()
    expect(await test.run(args)).toBe(2)
    expect(test.engineFactory).not.toHaveBeenCalled()
    expect(test.json()).toMatchObject({ error: { code: 'INVALID_OPTIONS' } })
    expect(test.lines()).toHaveLength(1)
  })
  it('passes subcommand config before global and environment selection', async () => {
    vi.stubEnv('LEXAFLOW_CONFIG', 'environment.json')
    for (const [args, config] of [[['--config', 'global.json', 'status', '--config', 'command.json', '--json'], 'command.json'], [['--config', 'global.json', 'status', '--json'], 'global.json'], [['status', '--json'], 'environment.json']] satisfies Array<[string[], string]>) {
      const test = harness()
      expect(await test.run(args)).toBe(0)
      expect(test.engineFactory).toHaveBeenCalledWith(expect.objectContaining({ config }))
    }
  })
  it('routes default translate and keeps partial normal results with nonzero exits', async () => {
    const test = harness()
    vi.mocked(test.engine.translate).mockResolvedValue(translationResult({ pending: 1, failed: 1 }))
    expect(await test.run(['--json', '--dry'])).toBe(1)
    expect(test.json()).toMatchObject({ pending: 1, failed: 1 })
    expect(test.lines()).toHaveLength(1)
  })
  it('imports despite invalid ambient/global/explicit config', async () => {
    vi.stubEnv('LEXAFLOW_CONFIG', 'missing.json')
    const test = harness()
    expect(await test.run(['--config', 'also-missing.json', 'import', '--config', 'bad.json', '--format', 'i18next', '--input', 'in.json', '--output', 'out.json', '--json'])).toBe(0)
    expect(test.engineFactory).not.toHaveBeenCalled()
    expect(test.importCatalog).toHaveBeenCalledOnce()
    expect(test.json()).toMatchObject({ imported: 1 })
  })
  it('retains existing review, QA, lock and source validation flags', async () => {
    const cases = [
      ['validate', '--json'], ['status', '--json', '--locales', 'fr'], ['adopt', '--json', '--locales', 'fr', '--reset-lock', '--dry'],
      ['qa', '--json', '--since', 'HEAD', '--include-reviewed', '--all'], ['review', '--json', '--checks', 'script,plural-forms', '--recheck', '--min-severity', 'warning', '--dry'],
      ['review', '--json', '--provider', 'ai', '--ai-provider', 'anthropic', '--ai-model', 'claude-haiku-5-5', '--dry'],
      ['lock', 'merge', 'a=b.json=', '--json', '--dry'],
    ]
    for (const args of cases) { const test = harness(); expect(await test.run(args)).toBe(0); expect(test.lines()).toHaveLength(1) }
  })
})

describe('signals', () => {
  function signalHarness() {
    const hardExit = vi.fn()
    let stdout = ''
    const reporter = createJsonReporter({ json: true, stdout: new Writable({ write(chunk: Buffer, _encoding, done) { stdout += chunk.toString(); done() } }), stderr: new Writable({ write(_chunk, _encoding, done) { done() } }) })
    const engine = createFakeGroupEngine()
    const runtime = createProgram({ reporter, dependencies: { engineFactory: async () => ({ engine, sourceLocale: 'en' }), importCatalog: vi.fn(), fileExists: () => true }, signals: { hardExit } })
    return { engine, hardExit, stdout: () => stdout, run: (args: string[]) => runReportedCommand(runtime.program, args, reporter, runtime.actionExit) }
  }

  it.each([['SIGTERM', 143], ['SIGHUP', 129], ['SIGINT', 130]] as const)('stops translate gracefully on %s and exits %i', async (signal, code) => {
    const test = signalHarness()
    const before = process.listenerCount(signal)
    const started = Promise.withResolvers<AbortSignal>()
    vi.mocked(test.engine.translate).mockImplementation(async options => {
      const abort = options?.signal
      if (abort === undefined) throw new Error('Control signal missing')
      started.resolve(abort)
      await new Promise<void>(resolve => abort.addEventListener('abort', () => resolve(), { once: true }))
      return translationResult({ pending: 1, cancelled: true })
    })
    const running = test.run(['translate', '--json'])
    await started.promise
    expect(process.listenerCount(signal)).toBe(before + 1)
    process.emit(signal)
    expect(await running).toBe(code)
    expect(JSON.parse(test.stdout())).toMatchObject({ cancelled: true })
    expect(test.hardExit).not.toHaveBeenCalled()
    expect(process.listenerCount(signal)).toBe(before)
  })

  it('lets a command without cancellation finish its write, then exits 128+n; a second signal exits at once', async () => {
    const test = signalHarness()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    vi.mocked(test.engine.adopt).mockImplementation(async () => { started.resolve(); await release.promise; return { locales: [], cleared: 0, written: true, invalid: 0, diagnostics: [] } })
    const running = test.run(['adopt', '--json', '--locales', 'fr'])
    await started.promise
    process.emit('SIGTERM')
    expect(test.hardExit).not.toHaveBeenCalled()
    process.emit('SIGINT')
    expect(test.hardExit).toHaveBeenCalledExactlyOnceWith(130)
    release.resolve()
    expect(await running).toBe(143)
    expect(JSON.parse(test.stdout())).toMatchObject({ written: true })
  })

  it.each([['SIGTERM', 143], ['SIGINT', 130]] as const)('exits a command that does not read the signal at once on the first %s', async (signal, code) => {
    const test = signalHarness()
    const before = process.listenerCount(signal)
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    vi.mocked(test.engine.status).mockImplementation(async () => { started.resolve(); await release.promise; return { diagnostics: [], locales: [], totalKeys: 0 } })
    const running = test.run(['status', '--json'])
    await started.promise
    process.emit(signal)
    expect(test.hardExit).toHaveBeenCalledExactlyOnceWith(code)
    release.resolve()
    await running
    expect(process.listenerCount(signal)).toBe(before)
  })
})

describe('JSON help and version', () => {
  it.each([[['--json', '--help'], 'help'], [['status', '--help', '--json'], 'help'], [['--version', '--json'], 'version']])('prints one JSON document for %j', async (args, field) => {
    const test = harness()
    expect(await test.run(args)).toBe(0)
    expect(test.lines()).toHaveLength(1)
    expect(test.json()).toEqual({ [field]: expect.any(String) })
  })
})

describe('option validation before side effects', () => {
  it.each([
    [['translate', '--json', '--verbose', '--quiet'], 'Choose either --verbose or --quiet'],
    [['translate', '--json', '--provider', 'google'], '--provider: Invalid option'],
    [['translate', '--json', '--batch-timeout', '10'], '--batch-timeout and --batch-adopt need --batch'],
    [['translate', '--json', '--no-batch', '--batch-adopt', 'abc'], '--no-batch cannot be combined'],
    [['qa', '--json', '--limit', '5', '--all'], 'Choose either --limit or --all'],
    [['adopt', '--json'], '--locales: is required'],
    [['glossary', 'suggest', '--json', '--out', 'g.json'], '--locales: is required'],
  ])('%j', async (args, message) => {
    const test = harness()
    expect(await test.run(args)).toBe(2)
    expect(test.json()).toMatchObject({ error: { code: 'INVALID_OPTIONS', message: expect.stringContaining(message) } })
    expect(test.engine.translate).not.toHaveBeenCalled()
    expect(test.engine.adopt).not.toHaveBeenCalled()
  })

  it('accepts batch options when ai.batch enables batch mode', async () => {
    let stdout = ''
    const reporter = createJsonReporter({ json: true, stdout: new Writable({ write(chunk: Buffer, _encoding, done) { stdout += chunk.toString(); done() } }), stderr: new Writable({ write(_chunk, _encoding, done) { done() } }) })
    const engine = createFakeGroupEngine()
    const config = resolveConfig({ targetLocales: ['de'], sourceFiles: [], outputFormat: 'vue-i18n', adapter: 'ai', ai: { provider: 'anthropic', batch: true } })
    const runtime = createProgram({ reporter, dependencies: { engineFactory: async () => ({ engine, sourceLocale: 'en', config }), importCatalog: vi.fn() } })
    expect(await runReportedCommand(runtime.program, ['translate', '--json', '--batch-timeout', '10'], reporter, runtime.actionExit)).toBe(0)
    expect(engine.translate).toHaveBeenCalledWith(expect.objectContaining({ batchTimeoutMinutes: 10 }))
    expect(JSON.parse(stdout)).toMatchObject({ translated: 0 })
  })
})

describe('command discovery without loading a project', () => {
  const routes = ['translate', 'validate', 'status', 'adopt', 'qa', 'review', 'glossary', 'glossary suggest', 'lock', 'lock merge', 'lock merge-driver', 'lock setup-git', 'recover', 'provider', 'init', 'import']

  it.each(routes)('shows usage and accepts help before required arguments for %s', async route => {
    const test = harness()
    expect(await test.run([...route.split(' '), '--help'])).toBe(0)
    const { help } = test.json()
    expect(help).toContain('Usage: lexaflow ' + route)
    expect(help).toContain('--help')
    expect(test.engineFactory).not.toHaveBeenCalled()
  })

  it('documents each registered option in the CLI reference', () => {
    const reference = readFileSync(new URL('../../../../docs/cli.md', import.meta.url), 'utf8')
    const documented = new Set(reference.match(/--[a-z][a-z-]*/g))
    function check(command: Command): void {
      for (const option of command.options) {
        if (option.long) expect(documented, command.name()).toContain(option.long)
      }
      command.commands.forEach(check)
    }
    check(createProgram().program)
  })

  it('explains adapter and provider choices directly in translate help', async () => {
    const test = harness()
    expect(await test.run(['translate', '--help'])).toBe(0)
    expect(test.json().help).toContain('Translation adapter: ai or deepl')
    expect(test.json().help).toContain('anthropic')
  })
})
