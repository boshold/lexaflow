import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const sdk = vi.hoisted(() => ({ created: vi.fn() }))
vi.mock('deepl-node', () => ({
  Translator: vi.fn(function (key: string) {
    sdk.created(key)
    return { getUsage: async () => ({}), translateText: async (texts: string[]) => texts.map(text => ({ text: `DE ${text}`, billedCharacters: text.length })) }
  }),
}))

import { createEngine, loadLexaflowConfig, resolveConfig } from '../../src/index.js'
import { getProviderDefinition } from '../../src/adapters/index.js'

const directories: string[] = []
afterEach(async () => { sdk.created.mockClear(); vi.restoreAllMocks(); vi.unstubAllEnvs(); for (const cwd of directories.splice(0)) await rm(cwd, { recursive: true, force: true }) })
async function fixture(settings: Record<string, unknown> = {}, count = 1, requireAiProvider = false) {
  const cwd = await mkdtemp(resolve('.loaded-provenance-'))
  directories.push(cwd)
  await writeFile(join(cwd, 'source.json'), JSON.stringify(Object.fromEntries(Array.from({ length: count }, (_, index) => [`key${index}`, `Label ${index}`]))))
  const file = join(cwd, 'lexaflow.config.json')
  await writeFile(file, JSON.stringify({ sourceLocale: 'en', targetLocales: ['de'], sourceFiles: ['source.json'], outputFormat: 'vue-i18n', outputDir: 'out', ...settings }))
  const config = await loadLexaflowConfig({ cwd, configFile: file, requireAiProvider })
  return { cwd, file, config }
}

describe('public loader to factory provenance', () => {
  it('preserves absent provider defaults through the plain public chain and output edits', async () => {
    const f = await fixture({ adapter: 'ai', ai: { provider: 'codex', review: false } }, 85)
    const createModel = vi.spyOn(getProviderDefinition('codex'), 'createModel').mockImplementation(() => { throw new Error('SDK forbidden') })
    expect(await createEngine(f.config, { cwd: f.cwd }).translate({ dry: true })).toMatchObject({ estimate: { total: { requests: 2 } } })
    f.config.outputDir = 'other'
    expect(await createEngine({ ...f.config }, { cwd: f.cwd }).translate({ dry: true })).toMatchObject({ estimate: { total: { requests: 2 } } })
    expect(createModel).not.toHaveBeenCalled()
  })

  it('preserves the loader root unless construction supplies another root', async () => {
    const first = await fixture({}, 1)
    const second = await fixture({}, 2)
    expect((await createEngine(first.config).status()).totalKeys).toBe(1)
    expect((await createEngine(first.config, { cwd: second.cwd }).status()).totalKeys).toBe(2)
  })

  it('honors explicit edits to canonical defaults before factory construction', async () => {
    const f = await fixture({ adapter: 'ai', ai: { provider: 'codex', review: false } }, 85)
    if (!f.config.ai) throw new Error('Expected AI config')
    f.config.ai.batchSize = 25
    expect(await createEngine(f.config, { cwd: f.cwd }).translate({ dry: true })).toMatchObject({ estimate: { total: { requests: 4 } } })
  })

  it('retains configured credentials when a nested provider model is edited', async () => {
    const f = await fixture({ adapter: 'ai', ai: { provider: 'openai', providers: { openai: { apiKey: 'fixture-key', model: 'original' } } } })
    if (!f.config.ai?.providers?.openai) throw new Error('Expected provider config')
    f.config.ai.providers.openai.model = 'edited'
    const createModel = vi.spyOn(getProviderDefinition('openai'), 'createModel').mockImplementation(config => {
      expect(config.apiKey).toBe('fixture-key')
      expect(config.model).toBe('edited')
      throw new Error('SDK intercepted')
    })
    await expect(createEngine(f.config, { cwd: f.cwd }).translate()).rejects.toThrow('SDK intercepted')
    expect(createModel).toHaveBeenCalledTimes(1)
  })

  it('never borrows hidden bindings from an unrelated shared output container', async () => {
    const f = await fixture({ adapter: 'ai', ai: { provider: 'codex', review: false } }, 85)
    const other = await fixture({ adapter: 'ai', ai: { provider: 'openai', providers: { openai: { apiKey: 'other-fixture-key' } } } })
    const createModel = vi.spyOn(getProviderDefinition('openai'), 'createModel').mockImplementation(() => { throw new Error('Foreign credentials borrowed') })
    const mixed = { ...f.config, output: other.config.output }
    expect(await createEngine(mixed, { cwd: f.cwd }).translate({ dry: true })).toMatchObject({ estimate: { total: { requests: 3, model: expect.stringMatching(/^codex\//) } } })
    expect(createModel).not.toHaveBeenCalled()
  })

  it.each(['plain', 'clone', 'reparse'] as const)('defers missing DeepL keys safely through %s config', async mode => {
    vi.stubEnv('PROVENANCE_MISSING_DEEPL', undefined)
    const f = await fixture({ adapter: 'deepl', deepl: { apiKey: '$PROVENANCE_MISSING_DEEPL' } })
    const config = mode === 'plain' ? f.config : mode === 'clone' ? { ...f.config, outputDir: 'other' } : resolveConfig({ ...f.config })
    const engine = createEngine(config, { cwd: f.cwd })
    await engine.status(); await engine.translate({ dry: true }); await engine.translate({ check: true })
    await expect(engine.translate()).rejects.toThrow(/PROVENANCE_MISSING_DEEPL.*not set/)
    expect(sdk.created).not.toHaveBeenCalled()
  })

  it('resolves an overridden DeepL reference before SDK construction', async () => {
    vi.stubEnv('PROVENANCE_DEEPL_KEY', 'resolved-fixture-key')
    const f = await fixture({ adapter: 'deepl', deepl: { apiKey: '$PROVENANCE_UNUSED_KEY' } })
    const engine = createEngine({ ...f.config, deepl: { ...f.config.deepl, apiKey: '$PROVENANCE_DEEPL_KEY' } }, { cwd: f.cwd })
    expect(await engine.translate()).toMatchObject({ translated: 1 })
    expect(sdk.created).toHaveBeenCalledExactlyOnceWith('resolved-fixture-key')
  })

  it('resolves newly overridden references on already resolved loader configs', async () => {
    vi.stubEnv('PROVENANCE_NEW_MISSING_KEY', undefined)
    const f = await fixture({ adapter: 'deepl', deepl: { apiKey: 'fixture-key' } }, 1, true)
    const engine = createEngine({ ...f.config, deepl: { ...f.config.deepl, apiKey: '$PROVENANCE_NEW_MISSING_KEY' } }, { cwd: f.cwd })
    await engine.status()
    await expect(engine.translate()).rejects.toThrow(/PROVENANCE_NEW_MISSING_KEY.*not set/)
    expect(sdk.created).not.toHaveBeenCalled()
  })

  it('keeps resolved escaped keys literal when replacing other DeepL options', async () => {
    vi.stubEnv('PROVENANCE_LITERAL_KEY', undefined)
    const f = await fixture({ adapter: 'deepl', deepl: { apiKey: '$$PROVENANCE_LITERAL_KEY' } }, 1, true)
    const engine = createEngine({ ...f.config, deepl: { ...f.config.deepl, formality: 'less' } }, { cwd: f.cwd })
    expect(await engine.translate()).toMatchObject({ translated: 1 })
    expect(sdk.created).toHaveBeenCalledExactlyOnceWith('$PROVENANCE_LITERAL_KEY')
  })

  it('rejects a missing overridden key even when mixed profiles reject provider bindings', async () => {
    vi.stubEnv('REVIEW_MISSING_DEEPL_KEY', undefined)
    const first = await fixture({ adapter: 'deepl', deepl: { apiKey: 'first-fixture-key' } }, 1, true)
    const second = await fixture({ adapter: 'deepl', deepl: { apiKey: 'second-fixture-key' } }, 1, true)
    const config = { ...first.config, output: second.config.output, deepl: { ...first.config.deepl, apiKey: '$REVIEW_MISSING_DEEPL_KEY' } }
    const engine = createEngine(config, { cwd: first.cwd })
    await engine.status(); await engine.translate({ check: true }); await engine.translate({ dry: true })
    await expect(engine.translate()).rejects.toThrow(/REVIEW_MISSING_DEEPL_KEY.*not set/)
    expect(sdk.created).not.toHaveBeenCalled()
  })

  it('resolves an explicit mixed-profile key without borrowing either profile credential', async () => {
    vi.stubEnv('REVIEW_EXPLICIT_DEEPL_KEY', 'explicit-resolved-key')
    const first = await fixture({ adapter: 'deepl', deepl: { apiKey: 'first-fixture-key' } }, 1, true)
    const second = await fixture({ adapter: 'deepl', deepl: { apiKey: 'second-fixture-key' } }, 1, true)
    expect(await createEngine({ ...first.config, output: second.config.output, deepl: { ...first.config.deepl, apiKey: '$REVIEW_EXPLICIT_DEEPL_KEY' } }, { cwd: first.cwd }).translate()).toMatchObject({ translated: 1 })
    expect(sdk.created).toHaveBeenCalledExactlyOnceWith('explicit-resolved-key')
  })

  it('keeps an unchanged resolved escaped key literal across mixed profile containers', async () => {
    vi.stubEnv('REVIEW_LITERAL_DEEPL_KEY', undefined)
    const first = await fixture({ adapter: 'deepl', deepl: { apiKey: '$$REVIEW_LITERAL_DEEPL_KEY' } }, 1, true)
    const second = await fixture({ adapter: 'deepl', deepl: { apiKey: 'second-fixture-key' } }, 1, true)
    expect(await createEngine({ ...first.config, output: second.config.output, deepl: { ...first.config.deepl, formality: 'less' } }, { cwd: first.cwd }).translate()).toMatchObject({ translated: 1 })
    expect(sdk.created).toHaveBeenCalledExactlyOnceWith('$REVIEW_LITERAL_DEEPL_KEY')
  })

  it('preserves actual config role collisions through the plain public chain', async () => {
    const f = await fixture({ adapter: 'ai', ai: {}, lockFile: 'lexaflow.config.json' })
    await expect(createEngine(f.config, { cwd: f.cwd }).translate()).rejects.toThrow(/collid/i)
  })

  it('refuses credentials from a different loaded AI section in a mixed clone', async () => {
    vi.stubEnv('OPENAI_API_KEY', undefined)
    const first = await fixture({ adapter: 'ai', ai: { provider: 'openai', providers: { openai: { apiKey: 'first-fixture-key' } } } })
    const second = await fixture({ adapter: 'ai', ai: { provider: 'openai', providers: { openai: { apiKey: 'second-fixture-key' } } } })
    const createModel = vi.spyOn(getProviderDefinition('openai'), 'createModel').mockImplementation(() => { throw new Error('Foreign credentials borrowed') })
    await expect(createEngine({ ...first.config, ai: second.config.ai }, { cwd: first.cwd }).translate()).rejects.toThrow(/AI_KEY_MISSING/)
    expect(createModel).not.toHaveBeenCalled()
  })

  it.each([false, true])('classifies malformed shared JSON safely (explicit=%s)', async explicit => {
    const f = await fixture()
    const cwd = join(f.cwd, 'malformed')
    await mkdir(cwd)
    const file = join(cwd, 'lexaflow.config.json')
    await writeFile(file, '{')
    await expect(loadLexaflowConfig({ cwd, ...(explicit ? { configFile: file } : {}), requireAiProvider: false })).rejects.toMatchObject({ name: 'ConfigError', code: 'CONFIG_LOAD_FAILED', file, message: expect.stringContaining(`Cannot load config ${file}`) })
    expect(await readFile(file, 'utf8')).toBe('{')
  })
})
