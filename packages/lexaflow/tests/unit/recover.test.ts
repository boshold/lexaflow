import { describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { resolveConfig } from '@bosdev/lexaflow-library'
import type { RecoveryResult } from '@bosdev/lexaflow-library'
import { createGroupedCommandHandlers } from '../../src/cli/grouped-commands.js'
import type { GroupedCommandDependencies, RecoveryInspection } from '../../src/cli/grouped-commands.js'
import { createRuntimeHandlers } from '../../src/cli/grouped-runtime.js'
import { createJsonReporter, runReportedCommand } from '../../src/cli/json-reporter.js'
import { createProgram } from '../../src/cli/index.js'
import { createFakeGroupEngine } from '../helpers/group-engine.js'

const inspection: RecoveryInspection = {
  journalPath: '/repo/.lexaflow-lock.json.lexaflow-transaction.json',
  ownerStatus: 'released', outcome: 'after',
  resources: [{ resource: { path: '/repo/locales/de.json' } }],
}

function sinks(json: boolean) {
  let stdout = ''
  let stderr = ''
  const reporter = createJsonReporter({ json, isTTY: false, env: {},
    stdout: new Writable({ write(chunk: Buffer, _encoding, done) { stdout += chunk.toString(); done() } }),
    stderr: new Writable({ write(chunk: Buffer, _encoding, done) { stderr += chunk.toString(); done() } }),
  })
  return { reporter, stdout: () => stdout, stderr: () => stderr }
}

function harness(recovery: NonNullable<GroupedCommandDependencies['recovery']>, json = false) {
  const out = sinks(json)
  const config = resolveConfig({ targetLocales: [], sourceFiles: [], outputFormat: 'vue-i18n' })
  const engineFactory = vi.fn(async () => ({ engine: createFakeGroupEngine(), sourceLocale: 'en', config }))
  const handlers = createGroupedCommandHandlers({ engineFactory, importCatalog: vi.fn(), reporter: out.reporter, cwd: '/repo', env: {}, recovery, fileExists: () => true })
  return { ...out, run: (input: Record<string, unknown>) => handlers.recover(input), config }
}

describe('lexaflow recover', () => {
  it('--dry-run inspects without recovering', async () => {
    const recover = vi.fn(async (): Promise<RecoveryResult> => ({ recovered: true, outcome: 'after', revision: 2 }))
    const test = harness({ inspect: vi.fn(async () => inspection), recover }, true)
    expect(await test.run({ dryRun: true, json: true })).toBe(0)
    expect(recover).not.toHaveBeenCalled()
    expect(JSON.parse(test.stdout())).toEqual({ pending: true, outcome: 'after', ownerStatus: 'released', journalPath: inspection.journalPath, resources: ['/repo/locales/de.json'] })
  })

  it('shows an outstanding charge without a file journal and keeps dry run read-only', async () => {
    const recover = vi.fn()
    const test = harness({ inspect: async () => null, inspectCost: async () => true, recover }, true)
    expect(await test.run({ dryRun: true, json: true })).toBe(0)
    expect(JSON.parse(test.stdout())).toEqual({ pending: true, providerCost: 'unknown' })
    expect(recover).not.toHaveBeenCalled()
  })

  it('warns about possible charges alongside the transaction files in a dry run', async () => {
    const recover = vi.fn()
    const test = harness({ inspect: async () => inspection, inspectCost: async () => true, recover })
    expect(await test.run({ dryRun: true })).toBe(0)
    expect(test.stdout()).toContain('/repo/locales/de.json')
    expect(test.stdout()).toContain('Check usage before running recover --acknowledge-provider-cost')
    expect(recover).not.toHaveBeenCalled()
  })

  it.each(['before', 'after'] as const)('previews and reports the %s transaction outcome', async outcome => {
    const resources = ['/repo/locales/de.json', '/repo/lock.json']
    const inspect = vi.fn(async () => ({ ...inspection, outcome, resources: resources.map(path => ({ resource: { path } })) }))
    const recover = vi.fn(async (): Promise<RecoveryResult> => ({ recovered: true, outcome, revision: 3 }))
    const preview = harness({ inspect, recover })
    expect(await preview.run({ dryRun: true })).toBe(0)
    expect(inspect).toHaveBeenCalledExactlyOnceWith({ cwd: '/repo', config: preview.config })
    expect(recover).not.toHaveBeenCalled()
    expect(preview.stdout()).toBe(`Interrupted transaction (${inspection.journalPath}), owner released; recovery rolls ${outcome === 'before' ? 'back' : 'forward'}:\n  /repo/locales/de.json\n  /repo/lock.json\n`)
    const live = harness({ inspect, recover })
    expect(await live.run({})).toBe(0)
    expect(live.stdout()).toBe(`Recovered the interrupted transaction (${outcome === 'before' ? 'rolled back' : 'rolled forward'}).\n`)
  })

  it.each([
    ['acknowledged', 0, 'File recovery complete. Possible provider charges acknowledged.'],
    ['unknown', 1, 'File recovery complete. Provider charges are unknown. Check usage before running recover --acknowledge-provider-cost.'],
  ] as const)('reports %s provider cost after recovery', async (providerCost, exit, message) => {
    const test = harness({ inspect: vi.fn(), recover: async () => ({ recovered: false, outcome: 'none', revision: null, providerCost }) })
    expect(await test.run({ acknowledgeProviderCost: providerCost === 'acknowledged' })).toBe(exit)
    expect(test.stdout()).toBe(message + '\n')
  })

  it('requires an explicit acknowledgement after file recovery for an outstanding charge', async () => {
    const recover = vi.fn<NonNullable<GroupedCommandDependencies['recovery']>['recover']>(
      async (_target, options) => ({ recovered: false, revision: null, outcome: 'none',
        providerCost: options.acknowledgeProviderCost ? 'acknowledged' : 'unknown' }),
    )
    const dependencies = { inspect: async () => null, recover }
    const unconfirmed = harness(dependencies, true)
    expect(await unconfirmed.run({ json: true })).toBe(1)
    expect(JSON.parse(unconfirmed.stdout())).toMatchObject({ providerCost: 'unknown' })
    expect(recover.mock.calls[0]?.[1]).not.toHaveProperty('acknowledgeProviderCost')
    const confirmed = harness(dependencies, true)
    expect(await confirmed.run({ acknowledgeProviderCost: true, json: true })).toBe(0)
    expect(JSON.parse(confirmed.stdout())).toMatchObject({ providerCost: 'acknowledged' })
    expect(recover.mock.calls[1]?.[1].acknowledgeProviderCost).toBe(true)
  })

  it('recovers an interrupted transaction and reports one JSON document', async () => {
    const recover = vi.fn(async (): Promise<RecoveryResult> => ({ recovered: true, outcome: 'after', revision: 2 }))
    const test = harness({ inspect: vi.fn(async () => inspection), recover }, true)
    expect(await test.run({ json: true })).toBe(0)
    expect(recover).toHaveBeenCalledWith({ config: test.config, cwd: '/repo' }, expect.objectContaining({ signal: expect.any(AbortSignal) }))
    expect(JSON.parse(test.stdout())).toEqual({ recovered: true, outcome: 'after', revision: 2 })
  })

  it('reports in text when nothing is pending', async () => {
    const recovery = { inspect: vi.fn(async () => null), recover: vi.fn(async (): Promise<RecoveryResult> => ({ recovered: false, outcome: 'none', revision: null })) }
    const dry = harness(recovery)
    expect(await dry.run({ dryRun: true })).toBe(0)
    expect(dry.stdout()).toBe('No interrupted transaction.\n')
    const live = harness(recovery)
    expect(await live.run({})).toBe(0)
    expect(live.stdout()).toBe('No interrupted transaction.\n')
  })

  it('exits 1 with RECOVERY_CONFLICT when recovery conflicts with current files', async () => {
    const conflict = Object.assign(new Error('conflict'), { name: 'RecoveryConflictError', code: 'RECOVERY_CONFLICT', paths: ['/repo/locales/de.json'] })
    const test = harness({ inspect: vi.fn(async () => inspection), recover: vi.fn(async () => { throw conflict }) }, true)
    expect(await test.run({ json: true })).toBe(1)
    expect(JSON.parse(test.stdout())).toMatchObject({ error: { code: 'RECOVERY_CONFLICT', file: '/repo/locales/de.json' } })
  })

  it('rejects unknown options with exit 2', async () => {
    const test = harness({ inspect: vi.fn(async () => null), recover: vi.fn() })
    expect(await test.run({ force: true })).toBe(2)
    expect(test.stderr()).toContain('INVALID_OPTIONS')
  })

  it('uses the library recovery through the runtime', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'lexaflow-recover-'))
    try {
      await writeFile(join(cwd, 'lexaflow.config.json'), JSON.stringify({ targetLocales: ['de'], sourceFiles: [], outputFormat: 'vue-i18n' }))
      const out = sinks(true)
      expect(await createRuntimeHandlers({ cwd, reporter: out.reporter }).recover({ dryRun: true, json: true })).toBe(0)
      expect(JSON.parse(out.stdout())).toEqual({ pending: false })
    } finally { await rm(cwd, { recursive: true, force: true }) }
  })

  it('routes `recover --dry-run --json` through the program', async () => {
    const out = sinks(true)
    const config = resolveConfig({ targetLocales: [], sourceFiles: [], outputFormat: 'vue-i18n' })
    const inspect = vi.fn(async () => null)
    const recover = vi.fn()
    const runtime = createProgram({ reporter: out.reporter, cwd: '/repo', dependencies: { engineFactory: async () => ({ engine: createFakeGroupEngine(), sourceLocale: 'en', config }), importCatalog: vi.fn(), recovery: { inspect, recover }, fileExists: () => true } })
    expect(await runReportedCommand(runtime.program, ['recover', '--dry-run', '--json'], out.reporter, runtime.actionExit)).toBe(0)
    expect(inspect).toHaveBeenCalledOnce()
    expect(recover).not.toHaveBeenCalled()
    expect(JSON.parse(out.stdout())).toEqual({ pending: false })
  })
})
