import { Writable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createProgram, resolveConfigOption } from '../../src/cli/index.js'
import { createJsonReporter, runReportedCommand } from '../../src/cli/json-reporter.js'
import { createFakeGroupEngine, translationResult } from '../helpers/group-engine.js'

function harness() {
  let stdout = ''
  let stderr = ''
  const reporter = createJsonReporter({ json: true,
    stdout: new Writable({ write(chunk: Buffer, _encoding, done) { stdout += chunk.toString(); done() } }),
    stderr: new Writable({ write(chunk: Buffer, _encoding, done) { stderr += chunk.toString(); done() } }),
  })
  const engine = createFakeGroupEngine()
  const engineFactory = vi.fn(async () => ({ engine, sourceLocale: 'en' }))
  const importCatalog = vi.fn(async () => ({ imported: 1, written: true, diagnostics: [] }))
  const runtime = createProgram({ reporter, dependencies: { engineFactory, importCatalog } })
  return { engine, engineFactory, importCatalog, json: () => JSON.parse(stdout), lines: () => stdout.trim().split('\n'), stderr: () => stderr,
    run: (args: string[]) => runReportedCommand(runtime.program, args, reporter, runtime.actionExit),
  }
}
afterEach(() => { vi.unstubAllEnvs() })

describe('actual root grouped routing', () => {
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
    expect(resolveConfigOption(undefined, '', 'config.json')).toBe('config.json')
  })
  it('routes default translate and keeps partial normal results with nonzero exits', async () => {
    const test = harness()
    vi.mocked(test.engine.translate).mockResolvedValue(translationResult({ pending: 1, failed: 1 }))
    expect(await test.run(['--json', '--dry'])).toBe(3)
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
      ['lock', 'merge', 'a=b.json=', '--json', '--dry'],
    ]
    for (const args of cases) { const test = harness(); expect(await test.run(args)).toBe(0); expect(test.lines()).toHaveLength(1) }
  })
})
