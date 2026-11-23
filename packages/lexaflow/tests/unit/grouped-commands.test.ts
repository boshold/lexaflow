import { Writable } from 'node:stream'
import { resolve } from 'node:path'
import { Command } from 'commander'
import { describe, expect, it, vi } from 'vitest'
import { ConfigError, ExecutionCleanupError, LockFileError, RunStoppedError, newQaFindings, qaFindingFingerprint } from '@bosdev/lexaflow-library'
import type { AdapterUsage, GroupCommandError, LexaflowEngine, GroupExecutionControl, QaFinding } from '@bosdev/lexaflow-library'
import { createGroupedCommandHandlers } from '../../src/cli/grouped-commands.js'
import { createJsonReporter, rawArgumentsRequestJson, runReportedCommand } from '../../src/cli/json-reporter.js'
import { adoptResult, createFakeGroupEngine, qaResult, reviewResult, statusResult, translationResult } from '../helpers/group-engine.js'

function harness(overrides: Partial<LexaflowEngine> = {}, options: { env?: NodeJS.ProcessEnv; globalConfig?: string; json?: boolean; executionControl?: GroupExecutionControl } = {}) {
  let stdout = ''
  let stderr = ''
  const engine = createFakeGroupEngine(overrides)
  const engineFactory = vi.fn(async () => ({ engine, sourceLocale: 'de' }))
  const importCatalog = vi.fn(async () => ({ imported: 2, written: true, diagnostics: [] }))
  const baseline = { read: vi.fn(async (): Promise<ReadonlySet<string>> => new Set()), write: vi.fn(async () => {}) }
  const reporter = createJsonReporter({
    json: options.json ?? true,
    stdout: new Writable({ write(chunk: Buffer, _encoding, done) { stdout += chunk.toString(); done() } }),
    stderr: new Writable({ write(chunk: Buffer, _encoding, done) { stderr += chunk.toString(); done() } }),
    env: {}, isTTY: false,
  })
  const handlers = createGroupedCommandHandlers({ engineFactory, importCatalog, reporter, baseline, fileExists: () => true, cwd: '/project', env: options.env ?? {}, globalConfig: options.globalConfig, executionControl: options.executionControl })
  return { engine, engineFactory, importCatalog, baseline, reporter, handlers, stdout: () => stdout, stderr: () => stderr, json: (): unknown => JSON.parse(stdout) }
}

function finding(patch: Partial<QaFinding> = {}): QaFinding {
  return { id: '["main",["job"]]', locale: 'en', namespace: 'main', key: 'job', check: 'script', severity: 'warning', message: 'Unexpected script', source: 'Auftrag', target: 'Order漢', ...patch }
}

describe('injected grouped routes', () => {
  it('parses translate policy, scoped filters and provider overrides before one invocation', async () => {
    const test = harness({ translate: vi.fn(async () => translationResult({ translated: 1, handWritten: ['fr'] })) })
    expect(await test.handlers.translate({ mode: 'missing', humanEdits: 'replace', locales: 'en, fr,en', keys: 'nav.*', maxCost: '1.25', aiProvider: 'anthropic', aiModel: 'test-model', provider: 'ai', nonInteractive: true })).toBe(0)
    expect(test.engine.translate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ mode: 'missing', humanEdits: 'replace', locales: ['en', 'fr'], keys: 'nav.*', maxCost: 1.25 }))
    expect(test.engineFactory).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cwd: '/project', provider: 'ai', aiProvider: 'anthropic', aiModel: 'test-model', requireAiProvider: true, nonInteractive: true }))
    expect(test.json()).toMatchObject({ handWritten: ['fr'] })
    expect(test.stderr()).toBe('')
  })

  it.each([
    { mode: 'all' }, { humanEdits: 'erase' }, { locales: '' }, { locales: 'en,,fr' }, { keys: ' ' },
    { mode: 'missing', force: true }, { mode: 'missing', prune: true }, { mode: 'missing', resetLock: true },
    { includeAdopted: true }, { includeAdopted: true, force: true, humanEdits: 'preserve' },
    { json: true, watch: true }, { unknown: true }, { aiProvider: 'other' },
    { maxCost: ' ' }, { maxCost: '0' }, { maxCost: '-1' }, { maxCost: 'NaN' }, { maxCost: 'Infinity' }, { maxCost: '0x10' },
  ])('rejects invalid translate input before creating an engine: %j', async input => {
    const test = harness()
    expect(await test.handlers.translate(input)).toBe(2)
    expect(test.engineFactory).not.toHaveBeenCalled()
    expect(test.json()).toMatchObject({ error: { code: 'INVALID_OPTIONS' } })
  })

  it('maps the batch flags to the engine options', async () => {
    const test = harness()
    expect(await test.handlers.translate({ batch: true, batchTimeout: '90', batchAdopt: 'msgbatch_01abc' })).toBe(0)
    expect(test.engine.translate).toHaveBeenCalledWith(expect.objectContaining({ batch: true, batchTimeoutMinutes: 90, batchAdopt: 'msgbatch_01abc' }))
    const discard = harness()
    expect(await discard.handlers.translate({ batchDiscard: true })).toBe(0)
    expect(discard.engine.translate).toHaveBeenCalledWith(expect.objectContaining({ batchAction: 'discard' }))
    const pending = harness()
    expect(await pending.handlers.translate({ batchDiscardPending: true, batchTimeout: '2.5' })).toBe(0)
    expect(pending.engine.translate).toHaveBeenCalledWith(expect.objectContaining({ batchAction: 'discard-pending', batchTimeoutMinutes: 2.5 }))
    const off = harness()
    expect(await off.handlers.translate({ batch: false })).toBe(0)
    expect(off.engine.translate).toHaveBeenCalledWith(expect.objectContaining({ batch: false }))
  })

  it.each([
    { batchCancel: true, batchDiscard: true }, { batchCancel: true, dry: true }, { batchDiscard: true, check: true },
    { batch: true, watch: true }, { batchTimeout: '0' }, { batchTimeout: '-5' }, { batchTimeout: '1e3' }, { batchTimeout: '50000' },
    { batchAdopt: 'id with spaces' }, { batchDiscard: true, batchDiscardPending: true }, { batchDiscardPending: true, dry: true },
  ])('rejects invalid batch input: %j', async input => {
    const test = harness()
    expect(await test.handlers.translate(input)).toBe(2)
    expect(test.engineFactory).not.toHaveBeenCalled()
  })

  it.each(['BATCH_OPEN', 'BATCH_ADOPT_AMBIGUOUS', 'BATCH_STATE_MISMATCH', 'BATCH_RESULTS_EXPIRED'])('reports %s from the engine with exit 2', async code => {
    const error = Object.assign(new Error('batch'), { name: 'BatchStateError', code })
    const test = harness({ translate: vi.fn(async () => { throw error }) })
    expect(await test.handlers.translate({ batch: true })).toBe(2)
    expect(test.json()).toMatchObject({ error: { code } })
  })

  it('maps include-adopted to explicit replacement and carries legacy flags', async () => {
    const test = harness()
    expect(await test.handlers.translate({ force: true, includeAdopted: true, prune: true, resetLock: true, dry: true, ci: true, quiet: true })).toBe(0)
    expect(test.engine.translate).toHaveBeenCalledWith(expect.objectContaining({ humanEdits: 'replace', includeAdopted: true, force: true, prune: true, resetLock: true, dry: true, ci: false }))
    expect(test.engineFactory).toHaveBeenCalledWith(expect.objectContaining({ requireAiProvider: false, nonInteractive: true }))
  })

  it.each([
    [{ config: 'command.ts' }, { globalConfig: 'global.ts', env: { LEXAFLOW_CONFIG: 'env.ts' } }, 'command.ts'],
    [{}, { globalConfig: 'global.ts', env: { LEXAFLOW_CONFIG: 'env.ts' } }, 'global.ts'],
    [{}, { env: { LEXAFLOW_CONFIG: 'env.ts' } }, 'env.ts'],
    [{}, { env: { LEXAFLOW_CONFIG: ' ' } }, undefined],
  ])('retains config precedence', async (input, options, expected) => {
    const test = harness({}, options)
    await test.handlers.validate(input)
    expect(test.engineFactory).toHaveBeenCalledWith(expect.objectContaining({ config: expected, requireAiProvider: false }))
  })

  it('uses offline check/dry factory readiness and awaits watch without output', async () => {
    const check = harness()
    await check.handlers.translate({ check: true })
    expect(check.engineFactory).toHaveBeenCalledWith(expect.objectContaining({ requireAiProvider: false }))
    const watch = harness({}, { json: false })
    expect(await watch.handlers.translate({ watch: true, mode: 'missing' })).toBe(0)
    expect(watch.engine.watch).toHaveBeenCalledWith(expect.objectContaining({ mode: 'missing' }))
    expect(watch.engine.translate).not.toHaveBeenCalled()
    expect(watch.stdout()).toBe('')
    const jsonWatch = harness()
    expect(await jsonWatch.handlers.translate({ watch: true })).toBe(2)
    expect(jsonWatch.engineFactory).not.toHaveBeenCalled()
  })

  it('reports validation failure and descriptive status without completeness failure', async () => {
    const invalid = harness({ validate: vi.fn(async () => ({ errors: [{ rule: 'source', key: 'broken', message: 'Invalid source' }], warnings: [], isValid: false })) })
    expect(await invalid.handlers.validate({})).toBe(2)
    expect(invalid.json()).toMatchObject({ isValid: false })
    const status = harness({ status: vi.fn(async () => statusResult({ totalKeys: 2, locales: [{ locale: 'fr', translated: 1, missing: 1, outdated: 1, drifted: 0, coverage: 50, invalid: 0, protected: 1, untracked: 1, countPending: 0, handWritten: true }] })) })
    expect(await status.handlers.status({ locales: 'fr' })).toBe(0)
    expect(status.engine.status).toHaveBeenCalledWith({ locales: ['fr'] })
    expect(status.json()).toMatchObject({ locales: [{ handWritten: true }] })
  })

  it('requires adoption locales and retains invalid adoption reports', async () => {
    const invalid = harness()
    expect(await invalid.handlers.adopt({})).toBe(2)
    expect(invalid.engineFactory).not.toHaveBeenCalled()
    const test = harness({ adopt: vi.fn(async () => adoptResult({ invalid: 1 })) })
    expect(await test.handlers.adopt({ locales: 'en', dry: true, resetLock: true })).toBe(1)
    expect(test.engine.adopt).toHaveBeenCalledWith({ locales: ['en'], dry: true, resetLock: true })
    expect(test.json()).toMatchObject({ invalid: 1 })
    expect(test.stdout().trim().split('\n')).toHaveLength(1)
    expect(test.stdout()).not.toContain('"error":')
  })

  it('passes the adoption origin and prints the origin counts', async () => {
    const result = adoptResult({ locales: [{ locale: 'fr', adopted: 3, handEdited: 1, unchanged: 0, missing: 0, origins: { machine: 2, baseline: 0, human: 1 } }] })
    const json = harness({ adopt: vi.fn(async () => result) })
    expect(await json.handlers.adopt({ locales: 'fr', origin: 'machine', dry: true })).toBe(0)
    expect(json.engine.adopt).toHaveBeenCalledWith({ locales: ['fr'], dry: true, resetLock: undefined, origin: 'machine' })
    expect(json.json()).toMatchObject({ locales: [{ origins: { machine: 2, baseline: 0, human: 1 } }] })
    const text = harness({ adopt: vi.fn(async () => result) }, { json: false })
    expect(await text.handlers.adopt({ locales: 'fr', origin: 'machine' })).toBe(0)
    expect(`${text.stdout()}${text.stderr()}`).toContain('fr: 3 adopted [2 machine, 1 human] (1 hand edit(s), kept by translate --force), 0 unchanged, 0 missing')
    const invalid = harness()
    expect(await invalid.handlers.adopt({ locales: 'fr', origin: 'human' })).toBe(2)
    expect(invalid.engineFactory).not.toHaveBeenCalled()
  })

  it.each(['RECOVERY_REQUIRED', 'SOURCE_CHANGED', 'OUTPUT_CHANGED'])('retains partial adoption JSON and fails on %s', async code => {
    const result = adoptResult({ written: true, diagnostics: [{ code, severity: 'error', message: code }] })
    const test = harness({ adopt: vi.fn(async () => result) })
    expect(await test.handlers.adopt({ locales: 'fr' })).toBe(1)
    expect(test.json()).toEqual(result)
    expect(test.stdout().trim().split('\n')).toHaveLength(1)
    expect(test.stdout()).not.toContain('"error":')
  })

  it.each([false, true])('reports merge persistence diagnostics once with exit 1, written=%s', async written => {
    const result = { added: 1, unchanged: 0, conflicts: [], written, diagnostics: [{ code: 'RECOVERY_REQUIRED', severity: 'error' as const, message: 'Local recovery required' }] }
    const test = harness({ mergeLocks: async () => result })
    expect(await test.handlers.merge({ sources: ['input.lock=shop'] })).toBe(1)
    expect(test.json()).toEqual(result)
    expect(test.stdout().trim().split('\n')).toHaveLength(1)
  })

  it('merges lock paths containing equals and keeps explicit conflicts successful', async () => {
    const test = harness({ mergeLocks: vi.fn(async () => ({ added: 1, unchanged: 0, conflicts: ['pair'], written: false })) })
    expect(await test.handlers.merge({ sources: ['file=old.json=namespace', 'root.json='], dry: true })).toBe(0)
    expect(test.engine.mergeLocks).toHaveBeenCalledWith({ sources: [{ file: 'file=old.json', namespace: 'namespace' }, { file: 'root.json', namespace: '' }], dry: true })
    expect(test.json()).toMatchObject({ conflicts: ['pair'] })
    const invalid = harness()
    expect(await invalid.handlers.merge({ sources: ['no-separator'] })).toBe(2)
    expect(invalid.engineFactory).not.toHaveBeenCalled()
  })

  it('imports without loading ambient config or constructing a facade', async () => {
    const test = harness({}, { globalConfig: '/missing/global.ts', env: { LEXAFLOW_CONFIG: '/missing/env.ts' } })
    expect(await test.handlers.import({ config: '/missing/ignored.ts', format: 'nuxt-i18n', input: 'old.json', output: 'source.json', locale: 'de' })).toBe(0)
    expect(test.engineFactory).not.toHaveBeenCalled()
    expect(test.importCatalog).toHaveBeenCalledExactlyOnceWith({ format: 'nuxt-i18n', input: 'old.json', output: 'source.json', locale: 'de', cwd: '/project' })
    expect(test.json()).toEqual({ imported: 2, written: true, diagnostics: [] })
    const invalid = harness()
    expect(await invalid.handlers.import({ format: 'unknown', input: 'a', output: 'b' })).toBe(2)
    expect(invalid.importCatalog).not.toHaveBeenCalled()
  })
})

describe('partial results and safe failures', () => {
  it.each(['translate', 'review'] as const)('reports %s cleanup failure as one partial result with nonzero exit', async operation => {
    const total: AdapterUsage = { requests: 2, inputTokens: null, outputTokens: null, costUsd: 0, paidEquivalentUsd: null, model: 'codex/fixture', billing: 'subscription' }
    const usage = { perLocale: {}, total }
    const diagnostics = [{ code: 'CLEANUP_TIMEOUT', message: 'Execution cleanup timed out', severity: 'error' as const }]
    const result = operation === 'translate' ? translationResult({ translated: 1, pending: 2, cancelled: true, usage, diagnostics }) : reviewResult({ cancelled: true, usage, diagnostics })
    const failed = async (): Promise<never> => { throw new ExecutionCleanupError(result) }
    for (const json of [true, false]) {
      const test = harness(operation === 'translate' ? { translate: failed } : { review: failed }, { json })
      expect(await test.handlers[operation]({})).toBe(1)
      expect(test.stderr()).toContain('CLEANUP_TIMEOUT')
      if (json) {
        expect(test.json()).toMatchObject(result)
        expect(test.stdout().trim().split('\n')).toHaveLength(1)
      } else expect(test.stdout()).toMatch(/Total\s+2\s+unknown\s+unknown/)
    }
  })

  it.each(['translate', 'review'] as const)('stops a pre-aborted %s before configuration or engine construction', async command => {
    const caller = new AbortController()
    caller.abort()
    const test = harness({}, { executionControl: { signal: caller.signal } })
    expect(await test.handlers[command]({})).toBe(130)
    expect(test.engineFactory).not.toHaveBeenCalled()
    expect(test.engine.translate).not.toHaveBeenCalled()
    expect(test.engine.review).not.toHaveBeenCalled()
    expect(test.json()).toEqual({ error: { code: 'CANCELLED', message: 'Command cancelled.' } })
  })
  it.each(['translate', 'review'] as const)('interrupts held %s configuration and never dispatches after late resolution', async command => {
    const caller = new AbortController()
    const test = harness({}, { executionControl: { signal: caller.signal } })
    const held = Promise.withResolvers<Awaited<ReturnType<typeof test.engineFactory>>>()
    const started = Promise.withResolvers<void>()
    test.engineFactory.mockImplementation(() => { started.resolve(); return held.promise })
    const running = test.handlers[command]({})
    await started.promise
    caller.abort()
    expect(await running).toBe(130)
    expect(test.json()).toEqual({ error: { code: 'CANCELLED', message: 'Command cancelled.' } })
    expect(test.stdout().trim().split('\n')).toHaveLength(1)
    held.resolve({ engine: test.engine, sourceLocale: 'de' })
    await Promise.resolve()
    expect(test.engine.translate).not.toHaveBeenCalled()
    expect(test.engine.review).not.toHaveBeenCalled()
  })
  it.each(['translate', 'review'] as const)('expires held %s configuration at the absolute deadline', async command => {
    vi.useFakeTimers()
    try {
      const test = harness({}, { executionControl: { deadlineAt: Date.now() + 100 } })
      const held = Promise.withResolvers<Awaited<ReturnType<typeof test.engineFactory>>>()
      const started = Promise.withResolvers<void>()
      test.engineFactory.mockImplementation(() => { started.resolve(); return held.promise })
      const running = test.handlers[command]({})
      await started.promise
      await vi.advanceTimersByTimeAsync(100)
      expect(await running).toBe(1)
      expect(test.json()).toEqual({ error: { code: 'DEADLINE_EXCEEDED', message: 'Command deadline exceeded.' } })
      expect(test.stdout().trim().split('\n')).toHaveLength(1)
      expect(vi.getTimerCount()).toBe(0)
      held.resolve({ engine: test.engine, sourceLocale: 'de' })
      await Promise.resolve()
      expect(test.engine.translate).not.toHaveBeenCalled()
      expect(test.engine.review).not.toHaveBeenCalled()
    } finally { vi.useRealTimers() }
  })
  it('interrupts held review baseline loading before configuration starts', async () => {
    const caller = new AbortController()
    const test = harness({}, { executionControl: { signal: caller.signal } })
    const held = Promise.withResolvers<ReadonlySet<string>>()
    const started = Promise.withResolvers<void>()
    test.baseline.read.mockImplementation(() => { started.resolve(); return held.promise })
    const running = test.handlers.review({ baseline: 'qa.json' })
    await started.promise
    caller.abort()
    expect(await running).toBe(130)
    expect(test.json()).toMatchObject({ error: { code: 'CANCELLED' } })
    expect(test.engineFactory).not.toHaveBeenCalled()
    expect(test.engine.review).not.toHaveBeenCalled()
    held.resolve(new Set())
  })
  it('forwards transient control outside parsed flags and retains a deadline partial result', async () => {
    const controller = new AbortController()
    const executionControl = { signal: controller.signal, deadlineAt: Date.now() + 60_000 }
    const result = reviewResult({ deadlineExceeded: true })
    const test = harness({ review: vi.fn(async () => result) }, { executionControl })
    expect(await test.handlers.review({})).toBe(1)
    expect(test.engine.review).toHaveBeenCalledWith(expect.objectContaining(executionControl))
    expect(test.json()).toEqual(result)
    expect(test.stdout().trim().split('\n')).toHaveLength(1)
  })
  it.each([
    ['CANCELLED', 130, 'Command cancelled.'],
    ['DEADLINE_EXCEEDED', 1, 'Command deadline exceeded.'],
  ])('maps a pre-result %s safely', async (code, exit, message) => {
    const test = harness({ translate: vi.fn(async () => { throw Object.assign(new Error('raw credential details'), { name: 'ExecutionStoppedError', code }) }) })
    expect(await test.handlers.translate({})).toBe(exit)
    expect(test.json()).toEqual({ error: { code, message } })
    expect(test.stdout().trim().split('\n')).toHaveLength(1)
  })
  it.each([
    [{ pending: 2 }, {}, 1], [{ pending: 2 }, { dry: true }, 0], [{ pending: 2 }, { check: true }, 3],
    [{ failed: 1 }, {}, 1], [{ failed: 1, pending: 1 }, { check: true }, 1], [{ cancelled: true }, {}, 130], [{ deadlineExceeded: true }, {}, 1],
    [{ stopped: { reason: 'budget', message: 'Stopped', pending: 2 } }, {}, 4],
    [{ translated: 1 }, { ci: true }, 3],
    // Core reports a failed locale write as failed > 0 with a WRITE_FAILED diagnostic: always 1, also under --check
    [{ failed: 1, diagnostics: [{ code: 'WRITE_FAILED', severity: 'error', message: 'Locale de not written' }] }, {}, 1],
    [{ failed: 1, pending: 1, diagnostics: [{ code: 'WRITE_FAILED', severity: 'error', message: 'Locale de not written' }] }, { check: true }, 1],
  ] satisfies Array<[Parameters<typeof translationResult>[0], Record<string, unknown>, number]>)('keeps normal partial JSON and exit mapping', async (patch, options, exit) => {
    const result = translationResult(patch)
    const test = harness({ translate: vi.fn(async () => result) })
    expect(await test.handlers.translate(options)).toBe(exit)
    expect(test.json()).toEqual(result)
    expect(test.stdout().trim().split('\n')).toHaveLength(1)
  })

  it('preserves result-bearing legacy RunStoppedError exactly once', async () => {
    const result = translationResult({ translated: 1, pending: 2, stopped: { reason: 'quota', message: 'Quota reached', pending: 2 } })
    const test = harness({ translate: vi.fn(async () => { throw new RunStoppedError(result) }) })
    expect(await test.handlers.translate({ ci: true })).toBe(4)
    expect(test.json()).toEqual(result)
  })

  it.each([
    [new ConfigError('Invalid lexaflow config:\n  - deepl.apiKey: environment variable "DEEPL_API_KEY" is not set'), 'CONFIG_INVALID', 'environment variable "DEEPL_API_KEY" is not set'],
    [new ConfigError('AI_KEY_MISSING: no API key for provider "openai"; set OPENAI_API_KEY or ai.providers.openai.apiKey'), 'AI_KEY_MISSING', 'set OPENAI_API_KEY'],
    [new LockFileError('Lock file .lexaflow-lock.json is not valid JSON'), 'LOCK_INVALID', 'is not valid JSON'],
    [{ name: 'GroupCommandError', code: 'SOURCE_INVALID', message: 'Source file is invalid.', exitCode: 2 } satisfies GroupCommandError, 'SOURCE_INVALID', 'Source file is invalid.'],
  ])('shows the actionable message of user errors', async (error, code, message) => {
    const test = harness({ validate: vi.fn(async () => { throw error }) })
    expect(await test.handlers.validate({})).toBe(2)
    expect(test.json()).toMatchObject({ error: { code, message: expect.stringContaining(message) } })
  })

  it('keeps raw details of domain errors out of the output', async () => {
    const test = harness({ validate: vi.fn(async () => { throw Object.assign(new Error('raw lock payload'), { name: 'GroupLockError', code: 'LOCK_UNSUPPORTED_VERSION' }) }) })
    expect(await test.handlers.validate({})).toBe(2)
    expect(test.json()).toMatchObject({ error: { code: 'LOCK_VERSION_UNSUPPORTED' } })
    expect(test.stdout()).not.toContain('raw lock payload')
  })

  it('redacts an arbitrary SDK exception and uses a normal terminal summary', async () => {
    const test = harness({ validate: vi.fn(async () => { throw new Error('sk-test-secret and raw prompt') }) })
    expect(await test.handlers.validate({})).toBe(1)
    expect(test.json()).toEqual({ error: { code: 'INTERNAL_ERROR', message: 'Internal error (Error). Rerun with --verbose for details.' } })
    const terminal = harness({}, { json: false })
    await terminal.handlers.translate({})
    expect(terminal.stdout()).toBe('0 translated, 0 pending, 0 failed\n')
  })

  it.each([
    [{ name: 'InspectionSnapshotError', code: 'RECOVERY_REQUIRED', paths: ['/project/lock.json', '/project/en.json'] }, 'RECOVERY_REQUIRED', '/project/lock.json'],
    [{ name: 'InspectionSnapshotError', code: 'CONCURRENT_MODIFICATION', paths: ['/project/source.json'] }, 'CONCURRENT_MODIFICATION', '/project/source.json'],
    [{ name: 'RecoveryConflictError', code: 'RECOVERY_CONFLICT', paths: ['/project/en.json', '/project/lock.json'] }, 'RECOVERY_CONFLICT', '/project/en.json'],
    [{ name: 'WriteResourceError', code: 'LOCK_CONTENDED', resources: ['/project/fr.json'] }, 'LOCK_CONTENDED', '/project/fr.json'],
  ])('preserves validated affected paths without raw domain exception text', async (fields, code, file) => {
    const error = Object.assign(new Error('private exception details'), fields)
    const test = harness({ status: vi.fn(async () => { throw error }) })
    expect(await test.handlers.status({})).toBe(1)
    expect(test.json()).toMatchObject({ error: { code, file } })
    expect(test.stdout()).not.toContain('private exception details')
  })

  it.each([
    { name: 'InspectionSnapshotError', code: 'RECOVERY_REQUIRED', paths: 'private path' },
    { name: 'InspectionSnapshotError', code: 'RECOVERY_REQUIRED', paths: ['/project/safe.json', 42] },
    { name: 'InspectionSnapshotError', code: 'RECOVERY_REQUIRED', paths: [] },
    { name: 'RecoveryConflictError', code: 'RECOVERY_CONFLICT' },
    { name: 'RecoveryConflictError', code: 'RECOVERY_CONFLICT', paths: [' '] },
    { name: 'WriteResourceError', code: 'LOCK_CONTENDED', resources: [null] },
    { name: 'WriteResourceError', code: 'LOCK_CONTENDED', resources: 'private resource' },
    { name: 'ProviderError', code: 'RECOVERY_REQUIRED', paths: ['/private/sdk-path'] },
    { name: 'InspectionSnapshotError', code: 'UNKNOWN_FAILURE', paths: ['/private/unknown'] },
  ])('redacts malformed or unknown domain errors', async fields => {
    const error = Object.assign(new Error('private exception details'), fields)
    const test = harness({ status: vi.fn(async () => { throw error }) })
    expect(await test.handlers.status({})).toBe(1)
    expect(test.json()).toEqual({ error: { code: 'INTERNAL_ERROR', message: `Internal error (${error.name}). Rerun with --verbose for details.` } })
    expect(test.stdout()).not.toMatch(/private|sdk-path|unknown/)
  })

  it('reports config loading errors from an injected factory once', async () => {
    const test = harness()
    test.engineFactory.mockRejectedValue(new ConfigError('Invalid lexaflow config:\n  - outputFormat: Invalid option'))
    expect(await test.handlers.status({ config: 'invalid.ts' })).toBe(2)
    expect(test.json()).toEqual({ error: { code: 'CONFIG_INVALID', message: 'Invalid lexaflow config:\n  - outputFormat: Invalid option' } })
    expect(test.engine.status).not.toHaveBeenCalled()
  })
})

describe('QA and review report contracts', () => {
  it('does not fail unfiltered warning findings and includes leftoverWords', async () => {
    const result = qaResult({ findings: [finding({ check: 'leftover', words: ['Auftrag'] })], warnings: 1 })
    const test = harness({ qa: vi.fn(async () => result) })
    expect(await test.handlers.qa({ locales: 'en', keys: 'job', limit: '0' })).toBe(0)
    expect(test.json()).toEqual({ ...result, leftoverWords: [{ word: 'Auftrag', findings: 1, locales: ['en'] }] })
    expect(test.engine.qa).toHaveBeenCalledWith({ locales: ['en'], keys: 'job', since: undefined })
    const failed = harness({ qa: vi.fn(async () => qaResult({ findings: [finding({ severity: 'error' })], errors: 1 })) })
    expect(await failed.handlers.qa({})).toBe(1)
  })

  it('says how many validation diagnostics the totals include', async () => {
    const diagnostic = { code: 'HTML_MESSAGE_ALLOWED', message: 'HTML is allowed', severity: 'warning' as const }
    const test = harness({ qa: vi.fn(async () => qaResult({ diagnostics: [diagnostic, diagnostic], warnings: 2 })) }, { json: false })
    expect(await test.handlers.qa({})).toBe(0)
    expect(test.stdout()).toContain('The totals include 2 message validation diagnostics (see the log)\n0 errors, 2 warnings, 0 info')
    const clean = harness({ qa: vi.fn(async () => qaResult()) }, { json: false })
    await clean.handlers.qa({})
    expect(clean.stdout()).not.toContain('The totals include')
  })

  it('filters baselines, ignores reviewed findings for failure and fails new warnings', async () => {
    const known = finding({ target: 'Known漢' })
    const fresh = finding({ key: 'fresh', id: 'fresh', target: 'Fresh漢' })
    const reviewed = finding({ key: 'accepted', id: 'accepted', reviewed: true, target: 'Reviewed漢' })
    const result = qaResult({ findings: [known, fresh, reviewed], warnings: 2, reviewed: 1 })
    const test = harness({ qa: vi.fn(async () => result) })
    const baseline = new Set([qaFindingFingerprint(known)])
    test.baseline.read.mockResolvedValue(baseline)
    expect(await test.handlers.qa({ baseline: 'baseline.txt', includeReviewed: true })).toBe(1)
    expect(test.baseline.read).toHaveBeenCalledWith(resolve('/project', 'baseline.txt'))
    expect(test.json()).toMatchObject({ newFindings: newQaFindings(result.findings, baseline) })
    const accepted = harness({ qa: vi.fn(async () => qaResult({ findings: [reviewed], errors: 0, reviewed: 1, newFindings: [reviewed], since: 'main' })) })
    expect(await accepted.handlers.qa({ since: 'main' })).toBe(0)
  })

  it('writes only the explicit QA baseline through its injected seam and exits successfully', async () => {
    const result = qaResult({ findings: [finding({ severity: 'error' })], errors: 1 })
    const test = harness({ qa: vi.fn(async () => result) })
    expect(await test.handlers.qa({ writeBaseline: 'new.baseline' })).toBe(0)
    expect(test.baseline.write).toHaveBeenCalledWith(resolve('/project', 'new.baseline'), result.findings)
    expect(test.engine.translate).not.toHaveBeenCalled()
  })

  it.each([
    {}, { baseline: 'known.baseline' }, { since: 'main' }, { includeReviewed: true },
    { writeBaseline: 'new.baseline' }, { baseline: 'known.baseline', writeBaseline: 'new.baseline', includeReviewed: true },
  ])('keeps structural failures actionable despite QA filters: %j', async options => {
    const accepted = finding({ severity: 'error', reviewed: true })
    const result = qaResult({
      findings: [accepted], newFindings: [], reviewed: 1, errors: 1,
      diagnostics: [{ code: 'TOKEN_MISMATCH', severity: 'error', message: 'Missing linked token', locale: 'en', key: 'job' }],
    })
    const test = harness({ qa: vi.fn(async () => result) })
    test.baseline.read.mockResolvedValue(new Set([qaFindingFingerprint(accepted)]))
    expect(await test.handlers.qa(options)).toBe(1)
    expect(test.json()).toMatchObject({ diagnostics: result.diagnostics, errors: 1 })
    expect(test.stdout().trim().split('\n')).toHaveLength(1)
    expect(test.stdout()).not.toContain('"error":')
    expect(test.stderr()).toBe('TOKEN_MISMATCH: Missing linked token\n')
    if (typeof options.writeBaseline === 'string') {
      expect(test.baseline.write).toHaveBeenCalledWith(resolve('/project', options.writeBaseline), result.findings)
    } else expect(test.baseline.write).not.toHaveBeenCalled()
  })

  it.each([{ baseline: 'known.baseline' }, { since: 'main' }, { writeBaseline: 'new.baseline' }])('keeps advisory links and filtered linguistic errors nonfatal: %j', async options => {
    const known = finding({ severity: 'error' })
    const result = qaResult({
      findings: [known], newFindings: [], errors: 1, warnings: 1,
      diagnostics: [{ code: 'LINK_UNAVAILABLE', severity: 'warning', message: 'Linked target is not in this snapshot' }],
    })
    const test = harness({ qa: vi.fn(async () => result) })
    test.baseline.read.mockResolvedValue(new Set([qaFindingFingerprint(known)]))
    expect(await test.handlers.qa(options)).toBe(0)
    expect(test.json()).toMatchObject({ diagnostics: result.diagnostics, errors: 1 })
  })

  it('refuses missing baselines before factory construction and reports write failures honestly', async () => {
    const missing = harness()
    missing.baseline.read.mockRejectedValue(new Error('private file contents'))
    expect(await missing.handlers.review({ baseline: 'missing.txt' })).toBe(2)
    expect(missing.engineFactory).not.toHaveBeenCalled()
    expect(missing.json()).toMatchObject({ error: { code: 'BASELINE_INVALID' } })
    expect(missing.stdout()).not.toContain('private')
    const failedWrite = harness()
    failedWrite.baseline.write.mockRejectedValue(new Error('private filesystem details'))
    expect(await failedWrite.handlers.qa({ writeBaseline: 'new.txt' })).toBe(1)
    expect(failedWrite.json()).toMatchObject({ error: { code: 'WRITE_FAILED' } })
  })

  it.each([{ since: 'main', baseline: 'old' }, { since: 'main', writeBaseline: 'new' }, { limit: '-1' }, { limit: '1.1' }, { limit: ' ' }, { limit: '5', all: true }])('rejects invalid QA options before I/O', async input => {
    const test = harness()
    expect(await test.handlers.qa(input)).toBe(2)
    expect(test.engineFactory).not.toHaveBeenCalled()
    expect(test.baseline.read).not.toHaveBeenCalled()
    expect(test.baseline.write).not.toHaveBeenCalled()
  })

  it('retains script/plural-forms filters and hand-written review counters', async () => {
    const locale = { locale: 'fr', selected: 1, toReview: 0, reviewed: 0, notSent: 0, corrected: 0, unchanged: 0, dropped: 0, failed: 0, skipped: { handWritten: 1, adopted: 0, pending: 0, drifted: 0, reviewed: 0, structural: 0 } }
    const test = harness({ review: vi.fn(async () => reviewResult({ locales: [locale] })) })
    expect(await test.handlers.review({ checks: 'script,plural-forms', locales: 'fr', dry: true, recheck: true, minSeverity: 'warning', maxCost: '2', baseline: 'known.txt' })).toBe(0)
    expect(test.engine.review).toHaveBeenCalledWith(expect.objectContaining({ checks: ['script', 'plural-forms'], locales: ['fr'], dry: true, recheck: true, minSeverity: 'warning', maxCost: 2, baseline: new Set() }))
    expect(test.json()).toMatchObject({ locales: [{ skipped: { handWritten: 1 } }] })
    expect(test.engineFactory).toHaveBeenCalledWith(expect.objectContaining({ requireAiProvider: false }))
    const failed = harness({ review: vi.fn(async () => reviewResult({ locales: [{ ...locale, failed: 1 }] })) })
    expect(await failed.handlers.review({})).toBe(1)
    const invalid = harness()
    expect(await invalid.handlers.review({ checks: 'empty' })).toBe(2)
    expect(invalid.engineFactory).not.toHaveBeenCalled()
  })

  it.each(['SOURCE_CHANGED', 'OUTPUT_CHANGED', 'LOCK_CHANGED', 'RECOVERY_REQUIRED'])('returns partial review JSON once and fails %s diagnostics', async code => {
    const result = reviewResult({ diagnostics: [{ code, severity: 'error', message: 'Review transaction requires attention' }] })
    const test = harness({ review: vi.fn(async () => result) })
    expect(await test.handlers.review({})).toBe(1)
    expect(test.json()).toEqual(result)
    expect(test.stdout().trim().split('\n')).toHaveLength(1)
  })

  it.each([[{ cancelled: true }, 130], [{ deadlineExceeded: true }, 1], [{ stopped: { reason: 'quota', message: 'Quota' } }, 4]] satisfies Array<[Parameters<typeof reviewResult>[0], number]>)('maps partial review outcomes', async (patch, code) => {
    const test = harness({ review: vi.fn(async () => reviewResult(patch)) })
    expect(await test.handlers.review({})).toBe(code)
    expect(test.json()).toEqual(reviewResult(patch))
  })
})

describe('isolated root integration', () => {
  it.each([[['validate', '--json', '--unknown']], [['status', '--json', '--locales']]])('reports Commander errors before any factory call', async args => {
    const test = harness({}, { json: rawArgumentsRequestJson(args) })
    const program = new Command()
    program.command('validate').option('--json').action(async opts => { await test.handlers.validate(opts) })
    program.command('status').option('--json').option('--locales <list>').action(async opts => { await test.handlers.status(opts) })
    expect(await runReportedCommand(program, args, test.reporter)).toBe(2)
    expect(test.json()).toMatchObject({ error: { code: 'INVALID_OPTIONS' } })
    expect(test.engineFactory).not.toHaveBeenCalled()
  })

  it('returns a captured command exit without a second error envelope', async () => {
    const test = harness({ translate: vi.fn(async () => translationResult({ pending: 2 })) })
    let exit = 0
    const program = new Command()
    program.command('translate').option('--json').action(async opts => { exit = await test.handlers.translate(opts) })
    expect(await runReportedCommand(program, ['translate', '--json'], test.reporter, () => exit)).toBe(1)
    expect(test.json()).toMatchObject({ pending: 2 })
    expect(test.stdout()).not.toContain('"error":')
  })
})

describe('grouped terminal compatibility reports', () => {
  const usage = { requests: 2, inputTokens: 100, outputTokens: 20, costUsd: 0.01, paidEquivalentUsd: 0.02, model: 'fake/model' }
  it.each([false, true])('prints the dry-run estimate range, or passes it through unchanged in JSON, with json=%s', async json => {
    const range = { low: 0.017, mid: 0.021, high: 0.028, calibrated: true, calibrationItems: 250 }
    const estimate = { perLocale: { de: { ...usage, range } }, total: { ...usage, range } }
    const test = harness({ translate: vi.fn(async () => translationResult({ estimate })) }, { json })
    expect(await test.handlers.translate({ dry: true, json })).toBe(0)
    if (json) expect(test.json()).toEqual(expect.objectContaining({ estimate }))
    else expect(test.stdout()).toContain('Range total: $0.021 (0.017–0.028, calibrated from 250 items)')
  })

  it.each([false, true])('exits 1 on a fatal stop with the message and a fix hint, json=%s', async json => {
    const stopped = { reason: 'fatal' as const, message: 'Review model rejected the request', pending: 2 }
    const result = translationResult({ translated: 3, pending: 2, stopped })
    const test = harness({ translate: vi.fn(async () => result) }, { json })
    expect(await test.handlers.translate({ json })).toBe(1)
    if (json) {
      expect(test.json()).toEqual(expect.objectContaining({ stopped }))
      expect(test.json()).not.toHaveProperty('error')
    } else {
      expect(test.stdout()).toContain('Error: Review model rejected the request. 3 translated, 2 pending. Completed translations are written; fix the review model or its credentials, then rerun.')
      expect(test.stdout()).not.toContain('Run again later')
    }
  })

  it('retains usage, flagged/echo/batch telemetry and hand-written/count reports', async () => {
    const test = harness({ translate: vi.fn(async () => translationResult({
      handWritten: ['fr'], countPending: 2, outdatedProtected: 3,
      usage: { perLocale: { fr: usage }, total: usage },
      acceptedEchoes: { fr: 1 }, acceptedEchoIds: { fr: ['opaque-id'] },
      reviewFlagged: { fr: { flagged: 1, total: 2 } }, batchSizeChanges: { fr: [{ afterBatch: 1, from: 40, to: 20 }] },
    })) }, { json: false })
    expect(await test.handlers.translate({})).toBe(0)
    for (const text of ['Usage', 'Hand-written: fr', '3 outdated hand-written value(s) kept; update them by hand or adopt them', '2 count message(s)', '1 of 2', 'opaque-id', '40', '20']) expect(test.stdout()).toContain(text)
  })
  it('prints no hand-written line when no locale is hand-written', async () => {
    const test = harness({ translate: vi.fn(async () => translationResult({ handWritten: [] })) }, { json: false })
    expect(await test.handlers.translate({})).toBe(0)
    expect(test.stdout()).not.toContain('Hand-written')
  })
  it('retains dry review counts, memory/hand-written skips and offline estimates', async () => {
    const test = harness({ review: vi.fn(async () => reviewResult({
      locales: [
        { locale: 'de', selected: 3, toReview: 1, reviewed: 0, corrected: 0, unchanged: 0, dropped: 0, failed: 0, notSent: 0, skipped: { adopted: 0, pending: 0, drifted: 0, structural: 0, reviewed: 2 } },
        { locale: 'fr', selected: 2, toReview: 0, reviewed: 0, corrected: 0, unchanged: 0, dropped: 0, failed: 0, notSent: 0, skipped: { handWritten: 2, adopted: 0, pending: 0, drifted: 0, structural: 0, reviewed: 0 } },
      ], estimate: { perLocale: { de: usage }, total: usage }, stopped: { reason: 'budget', message: 'Budget reached' },
    })) }, { json: false })
    expect(await test.handlers.review({ dry: true, maxCost: '0.5' })).toBe(4)
    for (const text of ['1 to review', '2 accepted earlier', 'fr: hand-written locale, not reviewed', 'Estimate', 'Dry run: nothing sent', 'Raise --max-cost to run it.']) expect(test.stdout()).toContain(text)
  })
  it('keeps partial translation diagnostics as one result and fails the command', async () => {
    const test = harness({ translate: vi.fn(async () => translationResult({ diagnostics: [{ code: 'OUTPUT_CHANGED', message: 'Edits preserved', severity: 'error', file: '/output.json' }] })) })
    expect(await test.handlers.translate({})).toBe(1)
    expect(test.json()).toMatchObject({ diagnostics: [{ code: 'OUTPUT_CHANGED' }] })
    expect(test.stdout().trim().split('\n')).toHaveLength(1)
  })

  it.each([
    [{ cancelled: true }, 130],
    [{ deadlineExceeded: true }, 1],
    [{ stopped: { reason: 'quota', message: 'Plan limit reached', pending: 2 } }, 4],
    [{ diagnostics: [{ code: 'PROVIDER_ERROR', message: 'Provider request failed', severity: 'error' }] }, 1],
  ] satisfies Array<[Parameters<typeof translationResult>[0] & Parameters<typeof reviewResult>[0], number]>)('retains nullable failed-attempt usage in partial JSON and terminal reports: %j', async (patch, exit) => {
    const row: AdapterUsage = { requests: 2, inputTokens: null, outputTokens: 0, cacheReadTokens: null, costUsd: 0, paidEquivalentUsd: null, model: 'claude-future', billing: 'subscription' }
    const partialUsage = { perLocale: { fr: row }, total: row }
    for (const json of [false, true]) {
      const translation = translationResult({ translated: 1, pending: 2, usage: partialUsage, ...patch })
      const translated = harness({ translate: async () => translation }, { json })
      expect(await translated.handlers.translate({})).toBe(exit)
      const reviewedResult = reviewResult({ usage: partialUsage, ...patch })
      const reviewed = harness({ review: async () => reviewedResult }, { json })
      expect(await reviewed.handlers.review({})).toBe(exit)
      for (const [test, result] of [[translated, translation], [reviewed, reviewedResult]] as const) {
        if (json) {
          expect(test.json()).toEqual(result)
          expect(test.stdout().trim().split('\n')).toHaveLength(1)
          expect(test.stderr()).toBe(result.diagnostics?.some(diagnostic => diagnostic.code === 'PROVIDER_ERROR')
            ? 'PROVIDER_ERROR: Provider request failed\n' : '')
        } else {
          expect(test.stdout()).toContain('Output tok  Cache read  Cost')
          expect(test.stdout()).toMatch(/fr\s+2\s+unknown\s+0\s+unknown\s+\$0\.0000 \(list unknown\)/)
          expect(test.stdout()).not.toContain('no price data')
        }
      }
    }
  })
})

describe('actionable terminal inspection reports', () => {
  it.each([false, true])('prints validation issue locations on stderr and preserves the result with json=%s', async json => {
    const result = {
      errors: [{ rule: 'message-syntax', file: 'source/settings.json', key: 'welcome', message: 'Unterminated interpolation' }],
      warnings: [{ rule: 'orphaned-keys', file: 'source/settings.json', key: 'old.title', message: 'Key no longer used' }],
      isValid: false,
    }
    const test = harness({ validate: vi.fn(async () => result) }, { json })
    expect(await test.handlers.validate({ json })).toBe(2)
    expect(test.stderr()).toBe('[error] [message-syntax] source/settings.json:welcome: Unterminated interpolation\n[warning] [orphaned-keys] source/settings.json:old.title: Key no longer used\n')
    if (json) {
      expect(test.json()).toEqual(result)
      expect(test.stdout().trim().split('\n')).toHaveLength(1)
    } else expect(test.stdout()).toBe('1 errors, 1 warnings\n')
  })
  it.each([false, true])('retains hand-written status, drift and coverage with json=%s', async json => {
    const result = statusResult({ totalKeys: 4, locales: [
      { locale: 'de', translated: 2, missing: 1, outdated: 1, outdatedProtected: 2, drifted: 0, coverage: 50, handWritten: true, invalid: 0, protected: 2, untracked: 0, countPending: 0 },
      { locale: 'fr', translated: 3, missing: 0, outdated: 0, drifted: 1, coverage: 75, invalid: 0, protected: 0, untracked: 0, countPending: 0 },
    ] })
    const test = harness({ status: vi.fn(async () => result) }, { json })
    expect(await test.handlers.status({ json })).toBe(0)
    if (json) expect(test.json()).toEqual(result)
    else {
      expect(test.stdout()).toContain('de: 2 present, 1 missing, 1 outdated, 2 outdated hand-written (kept), 0 drifted, 50% coverage (hand-written)')
      expect(test.stdout()).toContain('fr: 3 present, 0 missing, 0 outdated, 1 drifted, 75% coverage\n')
    }
    expect(test.stderr()).toBe('')
  })
  it.each([false, true])('lists pending groups under status with json=%s (#90)', async json => {
    const pendingGroups = [{ locale: 'de', namespace: '', key: 'home.title', reason: 'missing' as const }]
    const result = statusResult({ totalKeys: 1, locales: [{ locale: 'de', translated: 0, missing: 1, outdated: 0, drifted: 0, coverage: 0, invalid: 0, protected: 0, untracked: 0, countPending: 0, pendingGroups, pendingGroupsOmitted: 0 }] })
    const test = harness({ status: vi.fn(async () => result) }, { json })
    expect(await test.handlers.status({ json })).toBe(0)
    if (json) expect(test.json()).toEqual(result)
    else expect(test.stdout()).toContain('de: 0 present, 1 missing, 0 outdated, 0 drifted, 0% coverage\nPending de (1):\n  missing: home.title\n')
  })

  it.each([false, true])('lists pending groups under translate --check with json=%s (#90)', async json => {
    const pendingGroups = [{ locale: 'fr', namespace: 'app', key: 'title', reason: 'stale' as const }]
    const result = translationResult({ pending: 51, pendingGroups, pendingGroupsOmitted: { fr: 50 } })
    const test = harness({ translate: vi.fn(async () => result) }, { json })
    expect(await test.handlers.translate({ check: true, json })).toBe(3)
    if (json) expect(test.json()).toEqual(expect.objectContaining({ pendingGroups, pendingGroupsOmitted: { fr: 50 } }))
    else expect(test.stdout()).toContain('Pending fr (51):\n  stale: app::title\n  ...and 50 more; use --json for the list')
  })

  it.each([false, true])('retains locale adoption counts and the dry notice with json=%s', async json => {
    const result = adoptResult({ locales: [{ locale: 'de', adopted: 2, handEdited: 1, unchanged: 3, missing: 1, origins: { machine: 0, baseline: 0, human: 0 } }], invalid: 1 })
    const test = harness({ adopt: vi.fn(async () => result) }, { json })
    expect(await test.handlers.adopt({ locales: 'de', dry: true, json })).toBe(1)
    if (json) expect(test.json()).toEqual(result)
    else {
      expect(test.stdout()).toContain('de: 2 adopted (1 hand edit(s), kept by translate --force), 3 unchanged, 1 missing')
      expect(test.stdout()).toContain('1 invalid\nDry run: lock not written\n')
    }
  })
})

it('reports the file and position of loader syntax errors without their cause', async () => {
  const error = Object.assign(new ConfigError('Cannot load config /project/broken.json:3:5: Unexpected token'), { code: 'CONFIG_LOAD_FAILED', file: '/project/broken.json', line: 3, column: 5, cause: new Error('Private parser details') })
  const test = harness({ validate: vi.fn(async () => { throw error }) })
  expect(await test.handlers.validate({ json: true, verbose: true })).toBe(2)
  expect(test.json()).toEqual({ error: { code: 'CONFIG_LOAD_FAILED', message: 'Cannot load config /project/broken.json:3:5: Unexpected token', file: '/project/broken.json', line: 3, column: 5 } })
  expect(test.stdout()).not.toMatch(/private|cause/i)
  expect(test.stdout().trim().split('\n')).toHaveLength(1)
})
