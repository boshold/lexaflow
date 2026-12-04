import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createLoadedEngine, loadLexaflowConfigWithSources } from '@bosdev/lexaflow-library'
import type { TranslationAdapter } from '@bosdev/lexaflow-library'
import { createProgram } from '../../src/cli/index.js'
import { createJsonReporter, runReportedCommand } from '../../src/cli/json-reporter.js'
import type { GroupedCommandDependencies } from '../../src/cli/grouped-commands.js'

const ENV_SECRET = 'env-planted-secret-0123456789'
const CONFIG_SECRET = ['sk', 'config-planted-secret-0123456789'].join('-')
const dirs: string[] = []
afterEach(async () => { vi.unstubAllEnvs(); for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }) })

const base = { sourceLocale: 'en', targetLocales: ['de'], sourceFiles: ['source.json'], outputFormat: 'vue-i18n', outputDir: 'out' }
const CASES: Record<string, { config: string; file?: string; args?: string[]; adapter?: 'throws' | 'leaks' }> = {
  'config syntax error': { file: 'lexaflow.config.ts', config: `export default {\n  adapter: 'deepl', deepl: { apiKey: '${CONFIG_SECRET}' },\n  targetLocales: ['de' 'fr'],\n}\n` },
  'invalid config': { config: JSON.stringify({ ...base, outputFormat: 'nope', adapter: 'deepl', deepl: { apiKey: CONFIG_SECRET } }) },
  'missing env variable': { config: JSON.stringify({ ...base, adapter: 'deepl', deepl: { apiKey: '$LEXAFLOW_TEST_UNSET_KEY' }, outputDir: CONFIG_SECRET.slice(0, 2) }) },
  'AI_PROVIDER_UNRESOLVED': { config: JSON.stringify({ ...base, adapter: 'ai', ai: { providers: { openai: { apiKey: CONFIG_SECRET } } } }) },
  'AI_KEY_MISSING': { config: JSON.stringify({ ...base, adapter: 'ai', ai: { provider: 'anthropic', providers: { openai: { apiKey: CONFIG_SECRET } } } }) },
  'invalid option': { config: JSON.stringify({ ...base, adapter: 'deepl', deepl: { apiKey: CONFIG_SECRET } }), args: ['translate', '--max-cost', ENV_SECRET] },
  'internal error': { config: JSON.stringify({ ...base, adapter: 'deepl', deepl: { apiKey: CONFIG_SECRET } }), adapter: 'throws' },
  'provider request error': { config: JSON.stringify({ ...base, adapter: 'deepl', deepl: { apiKey: CONFIG_SECRET } }), adapter: 'leaks' },
}

async function run(name: string, json: boolean, verbose: boolean) {
  const testCase = CASES[name]!
  const cwd = await mkdtemp(join(tmpdir(), 'lexaflow-secret-redaction-')); dirs.push(cwd)
  await writeFile(join(cwd, 'source.json'), JSON.stringify({ title: 'Open settings' }))
  await writeFile(join(cwd, testCase.file ?? 'lexaflow.config.json'), testCase.config)
  let stdout = ''
  let stderr = ''
  const reporter = createJsonReporter({ json, verbose, isTTY: false,
    stdout: new Writable({ write(chunk: Buffer, _encoding, done) { stdout += chunk.toString(); done() } }),
    stderr: new Writable({ write(chunk: Buffer, _encoding, done) { stderr += chunk.toString(); done() } }),
  })
  const adapter: TranslationAdapter = {
    name: 'leaky', checkStatus: async () => ({ available: true }), validateConfig: () => {},
    translateBatch: async () => { throw Object.assign(new Error(`401 Unauthorized for key ${ENV_SECRET} / ${CONFIG_SECRET}`), { name: 'APIError', headers: { authorization: `Bearer ${ENV_SECRET}` } }) },
  }
  const engineFactory: GroupedCommandDependencies['engineFactory'] = async request => {
    const loaded = await loadLexaflowConfigWithSources({ cwd: request.cwd, configFile: request.config, requireAiProvider: false })
    reporter.redact.add([CONFIG_SECRET])
    const config = { ...loaded.config, adapter, translation: { ...loaded.config.translation, retries: 0, failureMode: 'abort' as const } }
    return { engine: createLoadedEngine({ ...loaded, config, createAdapter: async () => { if (testCase.adapter === 'leaks') return adapter; throw new Error(`internal ${ENV_SECRET} ${CONFIG_SECRET}`) } }), sourceLocale: 'en', config }
  }
  const runtime = createProgram({ cwd, reporter, dependencies: testCase.adapter === undefined ? undefined : { engineFactory } })
  const args = [...testCase.args ?? ['translate', '--non-interactive'], ...json ? ['--json'] : [], ...verbose ? ['--verbose'] : []]
  const code = await runReportedCommand(runtime.program, args, reporter, runtime.actionExit)
  return { code, output: `${stdout}\n${stderr}` }
}

describe('secret redaction', () => {
  it.each(Object.keys(CASES).flatMap(name => [false, true].flatMap(json => [false, true].map(verbose => [name, json, verbose] as const))))('never prints a planted key: %s (json=%s, verbose=%s)', async (name, json, verbose) => {
    vi.stubEnv('OPENAI_API_KEY', ENV_SECRET)
    vi.stubEnv('ANTHROPIC_API_KEY', undefined)
    vi.stubEnv('LEXAFLOW_AI_PROVIDER', undefined)
    const { code, output } = await run(name, json, verbose)
    expect(code).not.toBe(0)
    expect(output).not.toContain(ENV_SECRET)
    expect(output).not.toContain(CONFIG_SECRET)
    expect(output).not.toContain('config-planted')
  })

  it('still names the error, field and variable', async () => {
    vi.stubEnv('OPENAI_API_KEY', ENV_SECRET)
    vi.stubEnv('ANTHROPIC_API_KEY', undefined)
    vi.stubEnv('LEXAFLOW_AI_PROVIDER', undefined)
    expect((await run('missing env variable', false, false)).output).toContain('environment variable "LEXAFLOW_TEST_UNSET_KEY" is not set')
    expect((await run('invalid config', false, false)).output).toMatch(/CONFIG_INVALID: Invalid lexaflow config:\n {2}- outputFormat: /)
    expect((await run('AI_PROVIDER_UNRESOLVED', false, false)).output).toContain('AI_PROVIDER_UNRESOLVED')
    expect((await run('invalid option', false, false)).output).toContain('INVALID_OPTIONS: --max-cost: expected a positive number')
    expect((await run('config syntax error', false, false)).output).toMatch(/CONFIG_LOAD_FAILED: Cannot load config .*lexaflow\.config\.ts:3:\d+: /)
    const internal = await run('internal error', false, true)
    expect(internal.output).toContain('[redacted]')
  })
})
