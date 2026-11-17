import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Writable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createLoadedEngine, loadLexaflowConfigWithSources } from '@bosdev/lexaflow-library'
import type { TranslationAdapter } from '@bosdev/lexaflow-library'
import { createProgram } from '../../src/cli/index.js'
import { createJsonReporter, runReportedCommand } from '../../src/cli/json-reporter.js'
import type { GroupedCommandDependencies } from '../../src/cli/grouped-commands.js'

const dirs: string[] = []
afterEach(async () => { vi.unstubAllEnvs(); for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }) })
async function fixture() {
  const cwd = await mkdtemp(resolve('.public-cli-')); dirs.push(cwd)
  await writeFile(join(cwd, 'source.json'), JSON.stringify({ title: 'Open settings', list: ['First item', 'Second item'] }))
  await writeFile(join(cwd, 'lexaflow.config.json'), JSON.stringify({ sourceLocale: 'en', targetLocales: ['de', 'fr'], sourceFiles: ['source.json'], outputFormat: 'vue-i18n', outputDir: 'out', adapter: 'ai', ai: { provider: 'openai' } }))
  const adapter: TranslationAdapter = {
    name: 'offline', checkStatus: vi.fn(async () => ({ available: true })), validateConfig: vi.fn(),
    translateBatch: vi.fn(async request => ({ translations: request.texts.map(text => ({ id: text.id, translatedValue: text.value })) })),
    review: vi.fn(async request => ({ corrections: [], confirmedIds: request.texts.map(text => text.id), failed: 0, dropped: 0, notSent: 0 })),
  }
  const engineFactory: GroupedCommandDependencies['engineFactory'] = async request => {
    const loaded = await loadLexaflowConfigWithSources({ cwd: request.cwd, configFile: request.config, requireAiProvider: false })
    return { engine: createLoadedEngine({ ...loaded, config: { ...loaded.config, adapter }, createAdapter: async () => adapter }), sourceLocale: loaded.config.sourceLocale }
  }
  async function run(args: string[], realFactory = false) {
    let stdout = ''
    let stderr = ''
    const reporter = createJsonReporter({ json: true, stdout: new Writable({ write(chunk: Buffer, _encoding, done) { stdout += chunk.toString(); done() } }), stderr: new Writable({ write(chunk: Buffer, _encoding, done) { stderr += chunk.toString(); done() } }) })
    const runtime = createProgram({ cwd, reporter, dependencies: realFactory ? undefined : { engineFactory } })
    const code = await runReportedCommand(runtime.program, args, reporter, runtime.actionExit)
    expect(stdout.trim().split('\n')).toHaveLength(1)
    return { code, json: JSON.parse(stdout), stderr }
  }
  return { cwd, adapter, run, read: async (file: string) => JSON.parse(await readFile(join(cwd, file), 'utf8')) }
}

describe('actual public CLI and engine cutover', () => {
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
    expect(child.status, child.stderr).toBe(0)
    expect(child.stdout.trim().split('\n')).toHaveLength(1)
    expect(JSON.parse(child.stdout)).toMatchObject({ translated: 3 })
    expect(child.stderr).toContain('Offline provider progress')
    expect(child.stderr).toContain('Offline provider debug')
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
  it('reports malformed or missing explicit config and raw parse failures once', async () => {
    const f = await fixture()
    await writeFile(join(f.cwd, 'bad.json'), '{"targetLocales":false}')
    for (const config of ['bad.json', 'missing.json']) {
      const result = await f.run(['status', '--json', '--config', config], true)
      expect(result.code).toBe(2)
      expect(result.json).toMatchObject({ error: { code: 'CONFIG_INVALID' } })
    }
    await writeFile(join(f.cwd, 'broken.json'), '{')
    const broken = await f.run(['status', '--json', '--config', 'broken.json'], true)
    expect(broken.code).toBe(2)
    expect(broken.json).toEqual({ error: { code: 'CONFIG_INVALID', message: 'Configuration is invalid.', file: join(f.cwd, 'broken.json') } })
    expect(broken.stderr).not.toMatch(/SyntaxError|Unexpected|ParseError|JSONError/)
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
