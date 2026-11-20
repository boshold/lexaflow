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
