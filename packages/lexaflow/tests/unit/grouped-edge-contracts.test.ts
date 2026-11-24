import { getEventListeners } from 'node:events'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { ExecutionCleanupError } from '@bosdev/lexaflow-library'
import type { GroupDiagnostic, LexaflowEngine } from '@bosdev/lexaflow-library'
import { createGroupedCommandHandlers, type GroupedCommandDependencies } from '../../src/cli/grouped-commands.js'
import { createJsonReporter } from '../../src/cli/json-reporter.js'
import { createFakeGroupEngine, qaResult, reviewResult, translationResult } from '../helpers/group-engine.js'

function command(engine: Partial<LexaflowEngine> = {}, dependencies: Partial<Pick<GroupedCommandDependencies, 'executionControl' | 'importCatalog'>> = {}) {
  const stdout = new PassThrough({ encoding: 'utf8' })
  const stderr = new PassThrough({ encoding: 'utf8' })
  const reporter = createJsonReporter({ json: false, isTTY: false, stdout, stderr, env: {} })
  const engineFactory = vi.fn(async () => ({ engine: createFakeGroupEngine(engine), sourceLocale: 'en' }))
  const handlers = createGroupedCommandHandlers({ cwd: '/project', env: {}, engineFactory, reporter,
    importCatalog: vi.fn(), ...dependencies })
  return { handlers, engineFactory, stdout: () => stdout.read(), stderr: () => stderr.read() }
}

const warning: GroupDiagnostic = { code: 'PROVIDER_WARNING', message: 'Check source', severity: 'warning' }
const error: GroupDiagnostic = { code: 'WRITE_FAILED', message: 'Could not write', severity: 'error', file: 'de.json' }

describe('grouped CLI exit behavior', () => {
  it.each([
    { diagnostics: [warning], exit: 0 },
    { diagnostics: [warning, error], exit: 1 },
  ])('writes diagnostics for every affected operation, exit=$exit', async ({ diagnostics, exit }) => {
    const mergeLocks = vi.fn<LexaflowEngine['mergeLocks']>(async () => ({ written: false, added: 4, unchanged: 3, conflicts: [], diagnostics }))
    const translate = command({ translate: async () => translationResult({ diagnostics }) })
    const review = command({ review: async () => reviewResult({ diagnostics }) })
    const merge = command({ mergeLocks })
    const imported = command({}, { importCatalog: async () => ({ imported: 2, written: false, diagnostics }) })
    expect(await translate.handlers.translate({})).toBe(exit)
    expect(await review.handlers.review({})).toBe(exit)
    expect(await merge.handlers.merge({ sources: ['a=shared'], dry: true })).toBe(exit)
    expect(mergeLocks).toHaveBeenCalledExactlyOnceWith({ sources: [{ file: 'a', namespace: 'shared' }], dry: true })
    expect(merge.engineFactory).toHaveBeenCalledWith(expect.objectContaining({ requireAiProvider: false, nonInteractive: false }))
    expect(await imported.handlers.import({ input: 'de.json', output: 'source', format: 'i18next' })).toBe(exit)
    expect(imported.engineFactory).not.toHaveBeenCalled()
    const messages = ['PROVIDER_WARNING: Check source', ...(exit === 1 ? ['WRITE_FAILED: Could not write (de.json)'] : []), ''].join('\n')
    for (const result of [translate, review, merge, imported]) expect(result.stderr()).toBe(messages)
    expect(merge.stdout()).toBe('4 added, 3 unchanged, 0 conflicts\n')
    expect(imported.stdout()).toBe('2 imported, unchanged\n')
  })

  it('accepts an info-only comparison and preserves the informational finding', async () => {
    const info = { id: 'title', key: 'title', locale: 'de', namespace: '', check: 'script' as const, severity: 'info' as const, source: 'Title', target: 'Titel', message: 'Check script' }
    const qa = command({ qa: async () => qaResult({ findings: [info], newFindings: [info], infos: 1 }) })
    expect(await qa.handlers.qa({ since: 'main' })).toBe(0)
    expect(qa.stdout()).toContain('[de] title: Check script')
  })

  it('fails when CI receives group errors despite zero translated and failed counts', async () => {
    const result = translationResult({ errors: [{ key: 'title', locale: 'de', error: 'Validation failed' }] })
    const ci = command({ translate: async () => result })
    expect(await ci.handlers.translate({ ci: true })).toBe(1)
    expect(ci.engineFactory).toHaveBeenCalledWith(expect.objectContaining({ requireAiProvider: true, nonInteractive: true }))
    expect(ci.stdout()).toContain('[de] title: Validation failed')
  })

  it('reports a cleanup timeout with no partial result', async () => {
    const test = command({ translate: async () => { throw new ExecutionCleanupError() } })
    expect(await test.handlers.translate({})).toBe(1)
    expect(test.stdout()).toBeNull()
    expect(test.stderr()).toContain('CLEANUP_TIMEOUT')
  })

  it('renders a partial review after cleanup using completed review counts', async () => {
    const result = reviewResult({ locales: [{ locale: 'de', selected: 3, toReview: 3, reviewed: 1, corrected: 1, unchanged: 0, dropped: 0, failed: 0, notSent: 2, skipped: { adopted: 0, pending: 0, drifted: 0, structural: 0, reviewed: 0 } }] })
    const test = command({ review: async () => { throw new ExecutionCleanupError(result) } })
    expect(await test.handlers.review({})).toBe(1)
    expect(test.stdout()).toBe('de: 3 with findings, 1 reviewed, 1 corrected, 0 unchanged, 2 not sent (stopped)\n')
  })

  it.each(['translate', 'review', 'watch'] as const)('releases caller abort listeners after %s settles', async action => {
    const { signal } = new AbortController()
    const test = command({}, { executionControl: { signal } })
    const code = action === 'review' ? await test.handlers.review({}) : await test.handlers.translate({ watch: action === 'watch' })
    expect(code).toBe(0)
    expect(getEventListeners(signal, 'abort')).toHaveLength(0)
  })

  it.each([
    ['batchCancel', 'cancel'], ['batchDiscard', 'discard'], ['batchDiscardPending', 'discard-pending'],
  ])('can manage an existing batch through %s without enabling new batch jobs', async (flag, batchAction) => {
    const translate = vi.fn<LexaflowEngine['translate']>(async () => translationResult())
    const test = command({ translate })
    expect(await test.handlers.translate({ [flag]: true, batchTimeout: '2' })).toBe(0)
    const request = translate.mock.calls[0]?.[0]
    expect(request).toMatchObject({ batchAction, batchTimeoutMinutes: 2 })
    expect(request).not.toHaveProperty('batch')
    expect(request).not.toHaveProperty('batchAdopt')
  })

  it('omits unset batch options when forwarding normal translation requests', async () => {
    const translate = vi.fn<LexaflowEngine['translate']>(async () => translationResult())
    const test = command({ translate })
    expect(await test.handlers.translate({})).toBe(0)
    const request = translate.mock.calls[0]?.[0]
    for (const key of ['batch', 'batchAction', 'batchAdopt', 'batchTimeoutMinutes']) expect(request).not.toHaveProperty(key)
  })
})
