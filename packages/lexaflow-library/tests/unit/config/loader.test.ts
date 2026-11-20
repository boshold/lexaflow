import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { tmpdir } from 'node:os'
const detection = vi.hoisted(() => ({
  detectAiProviders: vi.fn(async () => [
    { provider: 'google', kind: 'api', label: 'Gemini API', state: 'missing-key', hint: 'set GOOGLE_AI_TOKEN' },
  ]),
}))

vi.mock('../../../src/adapters/ai/detect.js', () => detection)

import { detectFramework, loadAiProviderStatus, loadLexaflowConfig } from '../../../src/config/loader.js'
import { createEngine } from '../../../src/api/engine.js'
import { ConfigError } from '../../../src/core/errors.js'
import type { LexaflowConfig } from '../../../src/types/config.js'
import type { LexaflowConfigInput } from '../../../src/api/define-config.js'
import { resolveConfig } from '../../../src/config/resolve.js'
import { resolveAdapter } from '../../../src/adapters/registry.js'

function makeTmpDir(): string {
  const dir = resolve(tmpdir(), `lexaflow-config-test-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

describe('detectFramework', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = makeTmpDir()
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('detects vue-i18n from dependencies', () => {
    writeFileSync(join(tmpDir, 'package.json'), JSON.stringify({
      dependencies: { 'vue-i18n': '^9.0.0' },
    }))
    expect(detectFramework(tmpDir)).toBe('vue-i18n')
  })

  it('detects i18next from dependencies', () => {
    writeFileSync(join(tmpDir, 'package.json'), JSON.stringify({
      dependencies: { 'i18next': '^23.0.0' },
    }))
    expect(detectFramework(tmpDir)).toBe('i18next')
  })

  it('detects nuxt-i18n from @nuxtjs/i18n', () => {
    writeFileSync(join(tmpDir, 'package.json'), JSON.stringify({
      dependencies: { '@nuxtjs/i18n': '^8.0.0' },
    }))
    expect(detectFramework(tmpDir)).toBe('nuxt-i18n')
  })

  it('detects nuxt-i18n from nuxt-i18n package', () => {
    writeFileSync(join(tmpDir, 'package.json'), JSON.stringify({
      devDependencies: { 'nuxt-i18n': '^6.0.0' },
    }))
    expect(detectFramework(tmpDir)).toBe('nuxt-i18n')
  })

  it('prefers nuxt-i18n over vue-i18n when both present', () => {
    writeFileSync(join(tmpDir, 'package.json'), JSON.stringify({
      dependencies: { '@nuxtjs/i18n': '^8.0.0', 'vue-i18n': '^9.0.0' },
    }))
    expect(detectFramework(tmpDir)).toBe('nuxt-i18n')
  })

  it('detects from devDependencies', () => {
    writeFileSync(join(tmpDir, 'package.json'), JSON.stringify({
      devDependencies: { 'vue-i18n': '^9.0.0' },
    }))
    expect(detectFramework(tmpDir)).toBe('vue-i18n')
  })

  it('returns undefined when no framework found', () => {
    writeFileSync(join(tmpDir, 'package.json'), JSON.stringify({
      dependencies: { 'express': '^4.0.0' },
    }))
    expect(detectFramework(tmpDir)).toBeUndefined()
  })

  it('returns undefined when no package.json exists', () => {
    expect(detectFramework(join(tmpDir, 'nonexistent'))).toBeUndefined()
  })

  it('returns undefined for invalid package.json', () => {
    writeFileSync(join(tmpDir, 'package.json'), 'not json')
    expect(detectFramework(tmpDir)).toBeUndefined()
  })
})

describe('loadLexaflowConfig', () => {
  let tmpDir: string
  const originalEnv = process.env

  beforeEach(() => {
    tmpDir = makeTmpDir()
    process.env = { ...originalEnv }
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
    process.env = originalEnv
  })

  it('loads JSON config file', async () => {
    writeFileSync(join(tmpDir, 'lexaflow.config.json'), JSON.stringify({
      targetLocales: ['de', 'fr'],
      sourceFiles: ['src/**/*.json'],
      outputFormat: 'vue-i18n',
      deepl: { apiKey: 'test-key' },
    }))

    const config = await loadLexaflowConfig({ cwd: tmpDir })

    expect(config.targetLocales).toEqual(['de', 'fr'])
    expect(config.sourceFiles).toEqual(['src/**/*.json'])
    expect(config.outputFormat).toBe('vue-i18n')
    expect(config.sourceLocale).toBe('en') // default applied
  })

  it('defaults validation.htmlMessages from the output format', async () => {
    const load = async (outputFormat: string) => {
      const cwd = join(tmpDir, outputFormat)
      mkdirSync(cwd)
      writeFileSync(join(cwd, 'lexaflow.config.json'), JSON.stringify({ targetLocales: ['de'], sourceFiles: ['src/**/*.json'], outputFormat, deepl: { apiKey: 'test-key' } }))
      return (await loadLexaflowConfig({ cwd })).validation.htmlMessages
    }
    expect(await load('nuxt-i18n')).toBe('reject')
    expect(await load('vue-i18n')).toBe('allow')
  })

  it('applies defaults for missing fields', async () => {
    writeFileSync(join(tmpDir, 'lexaflow.config.json'), JSON.stringify({
      targetLocales: ['de'],
      sourceFiles: ['src/**/*.json'],
      outputFormat: 'i18next',
      deepl: { apiKey: 'test-key' },
    }))

    const config = await loadLexaflowConfig({ cwd: tmpDir })

    expect(config.sourceLocale).toBe('en')
    expect(config.outputDir).toBe('locales')
    expect(config.lockFile).toBe('.lexaflow-lock.json')
    expect(config.watch.debounce).toBe(500)
    expect(config.translation.concurrency).toBe(1)
  })

  it('defaults adapter to ai when only an ai section is configured', async () => {
    const ai = { provider: 'google', apiKey: 'test-key' }
    const load = async (config: Record<string, unknown>, overrides?: LexaflowConfigInput) => {
      const dir = join(tmpDir, String(Math.random()).slice(2))
      mkdirSync(dir)
      writeFileSync(join(dir, 'lexaflow.config.json'), JSON.stringify({ targetLocales: ['de'], sourceFiles: ['src/**/*.json'], ...config }))
      return (await loadLexaflowConfig({ cwd: dir, overrides })).adapter
    }

    expect(await load({ ai })).toBe('ai')
    expect(await load({ ai, deepl: { apiKey: 'test-key' } })).toBe('deepl')
    expect(await load({ adapter: 'deepl', ai, deepl: { apiKey: 'test-key' } })).toBe('deepl')
    expect(await load({ ai }, { adapter: 'deepl', deepl: { apiKey: 'k' } })).toBe('deepl')
  })

  it('overrides file config with programmatic overrides', async () => {
    writeFileSync(join(tmpDir, 'lexaflow.config.json'), JSON.stringify({
      targetLocales: ['de'],
      sourceFiles: ['src/**/*.json'],
      outputFormat: 'vue-i18n',
      sourceLocale: 'en',
      deepl: { apiKey: 'test-key' },
    }))

    const config = await loadLexaflowConfig({
      cwd: tmpDir,
      overrides: { sourceLocale: 'fr', targetLocales: ['en', 'de'] },
    })

    expect(config.sourceLocale).toBe('fr')
    expect(config.targetLocales).toEqual(['en', 'de'])
  })

  it('resolves $ENV_VAR in config values', async () => {
    process.env.TEST_ADAPTER = 'deepl'
    writeFileSync(join(tmpDir, 'lexaflow.config.json'), JSON.stringify({
      targetLocales: ['de'],
      sourceFiles: ['src/**/*.json'],
      outputFormat: 'vue-i18n',
      adapter: '$TEST_ADAPTER',
      deepl: { apiKey: 'test-key' },
    }))

    const config = await loadLexaflowConfig({ cwd: tmpDir })

    expect(config.adapter).toBe('deepl')
  })

  it('preserves escaped dollar values when passed to createEngine', async () => {
    process.env.literal = 'secret'
    writeFileSync(join(tmpDir, 'lexaflow.config.json'), JSON.stringify({
      targetLocales: ['de'],
      sourceFiles: ['src/**/*.json'],
      outputFormat: 'vue-i18n',
      deepl: { apiKey: '$$literal' },
    }))

    const config = await loadLexaflowConfig({ cwd: tmpDir })
    expect(config.deepl?.apiKey).toBe('$literal')
    expect(() => createEngine(config)).not.toThrow()
  })

  it('throws on missing env var reference', async () => {
    delete process.env.NONEXISTENT_VAR
    writeFileSync(join(tmpDir, 'lexaflow.config.json'), JSON.stringify({
      targetLocales: ['de'],
      sourceFiles: ['src/**/*.json'],
      outputFormat: 'vue-i18n',
      deepl: { apiKey: 'test-key' },
      adapter: '$NONEXISTENT_VAR',
    }))

    await expect(loadLexaflowConfig({ cwd: tmpDir })).rejects.toThrow(
      /environment variable "NONEXISTENT_VAR" is not set/,
    )
  })

  it('leaves deepl env references unresolved when the adapter is not deepl', async () => {
    delete process.env.UNSET_DEEPL_KEY
    writeFileSync(join(tmpDir, 'lexaflow.config.json'), JSON.stringify({
      targetLocales: ['de'],
      sourceFiles: ['src/**/*.json'],
      outputFormat: 'vue-i18n',
      adapter: 'ai',
      deepl: { apiKey: '$UNSET_DEEPL_KEY' },
      ai: { provider: 'google', apiKey: 'test-key' },
    }))

    const config = await loadLexaflowConfig({ cwd: tmpDir })

    expect(config.adapter).toBe('ai')
    expect(config.deepl?.apiKey).toBe('$UNSET_DEEPL_KEY')
  })

  it('resolves deepl env references when the adapter is deepl', async () => {
    process.env.SET_DEEPL_KEY = 'deepl-secret'
    writeFileSync(join(tmpDir, 'lexaflow.config.json'), JSON.stringify({
      targetLocales: ['de'],
      sourceFiles: ['src/**/*.json'],
      outputFormat: 'vue-i18n',
      adapter: 'deepl',
      deepl: { apiKey: '$SET_DEEPL_KEY' },
    }))

    const config = await loadLexaflowConfig({ cwd: tmpDir })

    expect(config.deepl?.apiKey).toBe('deepl-secret')
  })

  it('throws on an unset deepl env reference when the adapter is deepl', async () => {
    delete process.env.UNSET_DEEPL_KEY
    writeFileSync(join(tmpDir, 'lexaflow.config.json'), JSON.stringify({
      targetLocales: ['de'],
      sourceFiles: ['src/**/*.json'],
      outputFormat: 'vue-i18n',
      adapter: 'deepl',
      deepl: { apiKey: '$UNSET_DEEPL_KEY' },
    }))

    await expect(loadLexaflowConfig({ cwd: tmpDir })).rejects.toThrow(
      /deepl\.apiKey: environment variable "UNSET_DEEPL_KEY" is not set/,
    )
  })

  it('throws actionable error for invalid config', async () => {
    writeFileSync(join(tmpDir, 'lexaflow.config.json'), JSON.stringify({
      targetLocales: 'not-an-array',
      sourceFiles: ['src/**/*.json'],
      outputFormat: 'vue-i18n',
    }))

    await expect(loadLexaflowConfig({ cwd: tmpDir })).rejects.toThrow(
      /Invalid lexaflow config/,
    )
  })

  it('throws for invalid outputFormat', async () => {
    writeFileSync(join(tmpDir, 'lexaflow.config.json'), JSON.stringify({
      targetLocales: ['de'],
      sourceFiles: ['src/**/*.json'],
      outputFormat: 'unknown-format',
    }))

    await expect(loadLexaflowConfig({ cwd: tmpDir })).rejects.toThrow(
      /Invalid lexaflow config/,
    )
  })

  it('returns Zod-parsed result.data with defaults applied', async () => {
    writeFileSync(join(tmpDir, 'lexaflow.config.json'), JSON.stringify({
      targetLocales: ['de'],
      sourceFiles: ['src/**/*.json'],
      outputFormat: 'vue-i18n',
      deepl: { apiKey: 'test-key' },
    }))

    const config = await loadLexaflowConfig({ cwd: tmpDir })

    // Zod defaults should be applied
    expect(config.interpolation).toEqual({ prefix: '{{', suffix: '}}' })
    expect(config.output).toEqual({ namespaceMode: 'merge', indent: 2, sortKeys: true, flatKeys: false })
    expect(config.validation.dollarCheck).toBe(true)
  })

  it('works with no config file (defaults only + overrides)', async () => {
    const config = await loadLexaflowConfig({
      cwd: tmpDir,
      overrides: {
        targetLocales: ['de'],
        sourceFiles: ['src/**/*.json'],
        outputFormat: 'vue-i18n',
        deepl: { apiKey: 'test-key' },
      },
    })

    expect(config.sourceLocale).toBe('en')
    expect(config.targetLocales).toEqual(['de'])
  })
})

describe('loadLexaflowConfig with ai providers', () => {
  let tmpDir: string
  const originalEnv = process.env
  const base = {
    targetLocales: ['de'],
    sourceFiles: ['src/**/*.json'],
    outputFormat: 'vue-i18n',
    adapter: 'ai',
  }

  function writeShared(config: Record<string, unknown>): void {
    writeFileSync(join(tmpDir, 'lexaflow.config.json'), JSON.stringify({ ...base, ...config }))
  }

  function writeLocal(config: Record<string, unknown>, file = 'lexaflow.config.local.json'): void {
    writeFileSync(join(tmpDir, file), file.endsWith('.json') ? JSON.stringify(config) : `export default ${JSON.stringify(config)}\n`)
  }

  beforeEach(() => {
    tmpDir = makeTmpDir()
    process.env = { ...originalEnv }
    delete process.env.LEXAFLOW_AI_PROVIDER
    delete process.env.LEXAFLOW_AI_MODEL
    process.env.GOOGLE_AI_TOKEN = 'g-key'
    process.env.ANTHROPIC_API_KEY = 'a-key'
    delete process.env.OPENAI_API_KEY
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
    process.env = originalEnv
  })

  it('produces the same flat ai config for a legacy config as before', async () => {
    writeShared({ ai: { provider: 'google', model: 'gemini-x', apiKey: '$GOOGLE_AI_TOKEN', tier: 'free', review: false } })

    const config = await loadLexaflowConfig({ cwd: tmpDir })

    expect(config.ai).toEqual({
      provider: 'google',
      model: 'gemini-x',
      apiKey: 'g-key',
      tier: 'free',
      reasoning: 'none',
      review: false,
      reviewReasoning: 'low',
      temperature: 0.2,
      formality: 'prefer_more',
      formalityPerLocale: {},
      glossary: {},
      termNotes: {},
      customInstructions: [],
      includeKeyContext: true,
      batchSize: 40,
      echoThreshold: 0.8,
      adaptiveBatch: true,
      promptCache: true,
    })
  })

  it.each(['lexaflow.config.local.json', 'lexaflow.config.local.ts', 'lexaflow.config.local.mts', 'lexaflow.config.local.js', 'lexaflow.config.local.mjs'])(
    'lets %s override the provider without inheriting the shared shorthand',
    async (file) => {
      writeShared({ ai: { provider: 'google', model: 'gemini-x', apiKey: '$GOOGLE_AI_TOKEN' } })
      writeLocal({ ai: { provider: 'anthropic' } }, file)

      const config = await loadLexaflowConfig({ cwd: tmpDir })

      expect(config.ai).toMatchObject({ provider: 'anthropic', apiKey: 'a-key' })
      expect(config.ai).not.toHaveProperty('model')
    },
  )

  it('deep-merges local config over shared config and replaces arrays', async () => {
    writeShared({
      targetLocales: ['de', 'fr'],
      translation: { concurrency: 3, retries: 5, maxCost: 2 },
      ai: {
        provider: 'google',
        temperature: 0.5,
        customInstructions: ['shared'],
        glossary: { de: { cart: 'Warenkorb' } },
        providers: { anthropic: { model: 'claude-x', batchSize: 10 } },
      },
    })
    writeLocal({
      targetLocales: ['it'],
      translation: { concurrency: 2 },
      ai: {
        provider: 'anthropic',
        customInstructions: ['local'],
        glossary: { fr: { cart: 'Panier' } },
        providers: { anthropic: { reasoning: 'low' } },
      },
    })

    const config = await loadLexaflowConfig({ cwd: tmpDir })

    expect(config.targetLocales).toEqual(['it'])
    expect(config.translation).toEqual({ concurrency: 2, retries: 5, maxCost: 2, failureMode: 'continue', mode: 'incremental', humanEdits: 'preserve' })
    expect(config.ai).toMatchObject({
      provider: 'anthropic',
      model: 'claude-x',
      batchSize: 10,
      reasoning: 'low',
      temperature: 0.5,
      customInstructions: ['local'],
      glossary: { de: { cart: 'Warenkorb' }, fr: { cart: 'Panier' } },
    })
  })

  it('does not resolve env references of unused providers', async () => {
    delete process.env.UNSET_OPENAI_KEY
    writeShared({ ai: { provider: 'google', providers: { openai: { apiKey: '$UNSET_OPENAI_KEY' } } } })

    const config = await loadLexaflowConfig({ cwd: tmpDir })

    expect(config.ai).toMatchObject({ provider: 'google', apiKey: 'g-key' })
  })

  it('resolves env references in provider-independent ai fields', async () => {
    process.env.FORMALITY = 'less'
    writeShared({ ai: { provider: 'google', formality: '$FORMALITY' } })

    const config = await loadLexaflowConfig({ cwd: tmpDir })

    expect(config.ai).toMatchObject({ formality: 'less' })
  })

  it('applies aiProvider and aiModel options', async () => {
    writeShared({ ai: { provider: 'google' } })

    const config = await loadLexaflowConfig({ cwd: tmpDir, aiProvider: 'anthropic', aiModel: 'claude-y' })

    expect(config.ai).toMatchObject({ provider: 'anthropic', model: 'claude-y' })
  })

  it('throws AI_PROVIDER_UNRESOLVED when no provider is set', async () => {
    writeShared({ ai: { providers: { google: { model: 'x' } } } })

    const load = loadLexaflowConfig({ cwd: tmpDir })
    await expect(load).rejects.toThrow(ConfigError)
    await expect(loadLexaflowConfig({ cwd: tmpDir })).rejects.toThrow(
      /^AI_PROVIDER_UNRESOLVED: [\s\S]*--ai-provider[\s\S]*LEXAFLOW_AI_PROVIDER[\s\S]*lexaflow\.config\.local\.json\.\n  Run "lexaflow provider" in a terminal to choose interactively\.$/,
    )
  })

  it('uses onUnresolvedAiProvider when no provider is set', async () => {
    writeShared({ ai: {} })
    const onUnresolvedAiProvider = vi.fn(async () => 'anthropic' as const)

    const config = await loadLexaflowConfig({ cwd: tmpDir, onUnresolvedAiProvider })

    expect(onUnresolvedAiProvider).toHaveBeenCalledOnce()
    expect(config.ai).toMatchObject({ provider: 'anthropic', apiKey: 'a-key' })
  })

  it('passes provider detections to onUnresolvedAiProvider', async () => {
    writeShared({ ai: {} })
    detection.detectAiProviders.mockClear()
    const onUnresolvedAiProvider = vi.fn(async () => 'anthropic' as const)

    await loadLexaflowConfig({ cwd: tmpDir, onUnresolvedAiProvider })

    expect(detection.detectAiProviders).toHaveBeenCalledWith(expect.any(Object), process.env, { cwd: tmpDir })
    expect(onUnresolvedAiProvider).toHaveBeenCalledWith(
      [expect.objectContaining({ provider: 'google', state: 'missing-key' })],
      { configDir: tmpDir },
    )
  })

  it('skips detection when no onUnresolvedAiProvider is given', async () => {
    writeShared({ ai: {} })
    detection.detectAiProviders.mockClear()

    await expect(loadLexaflowConfig({ cwd: tmpDir })).rejects.toThrow(/^AI_PROVIDER_UNRESOLVED/)
    expect(detection.detectAiProviders).not.toHaveBeenCalled()
  })

  it('throws AI_PROVIDER_UNRESOLVED when onUnresolvedAiProvider returns nothing', async () => {
    writeShared({ ai: {} })

    await expect(loadLexaflowConfig({ cwd: tmpDir, onUnresolvedAiProvider: async () => undefined }))
      .rejects.toThrow(/^AI_PROVIDER_UNRESOLVED/)
  })

  describe('loadAiProviderStatus', () => {
    it('returns null selection, the config dir and detections from the merged ai config with keys', async () => {
      writeShared({ ai: { providers: { openai: { apiKey: '$UNSET_FOR_CONTEXT', model: 'gpt-x' } } } })
      detection.detectAiProviders.mockClear()

      const status = await loadAiProviderStatus({ cwd: tmpDir })

      expect(status).toEqual({
        configDir: tmpDir,
        selection: null,
        detections: [expect.objectContaining({ provider: 'google', state: 'missing-key' })],
      })
      expect(detection.detectAiProviders).toHaveBeenCalledWith(
        { providers: { openai: { apiKey: '$UNSET_FOR_CONTEXT', model: 'gpt-x' } } },
        process.env,
        { cwd: tmpDir },
      )
    })

    it('keeps detections and reports the error for an unknown provider', async () => {
      writeShared({ ai: {} })
      process.env.LEXAFLOW_AI_PROVIDER = 'nope'

      const status = await loadAiProviderStatus({ cwd: tmpDir })

      expect(status.selection).toBeNull()
      expect(status.selectionError).toMatch(/^AI_PROVIDER_UNKNOWN: .*"nope"/)
      expect(status.detections).toHaveLength(1)
    })

    it('reports the local selection without resolving keys', async () => {
      writeShared({ ai: { provider: 'openai' } })
      writeLocal({ ai: { provider: 'mistral' } })

      const context = await loadAiProviderStatus({ cwd: tmpDir })

      expect(context.selection).toEqual({ provider: 'mistral', source: 'local', modelSource: 'default' })
    })

    it('reports env and shared sources', async () => {
      writeShared({ ai: { provider: 'openai', model: 'gpt-x' } })
      expect((await loadAiProviderStatus({ cwd: tmpDir })).selection)
        .toEqual({ provider: 'openai', source: 'shared', modelSource: 'config' })

      process.env.LEXAFLOW_AI_PROVIDER = 'codex'
      expect((await loadAiProviderStatus({ cwd: tmpDir })).selection)
        .toEqual({ provider: 'codex', source: 'env', modelSource: 'default' })
    })

    it('uses the directory of --config', async () => {
      const nested = join(tmpDir, 'nested')
      mkdirSync(nested)
      writeFileSync(join(nested, 'custom.config.json'), JSON.stringify({ ...base, ai: {} }))
      writeFileSync(join(nested, 'lexaflow.config.local.json'), JSON.stringify({ ai: { provider: 'google' } }))

      const context = await loadAiProviderStatus({ cwd: tmpDir, configFile: 'nested/custom.config.json' })

      expect(context.configDir).toBe(nested)
      expect(context.selection).toMatchObject({ provider: 'google', source: 'local' })
    })
  })

  it('returns a key-less file config with requireAiProvider: false', async () => {
    delete process.env.UNSET_KEY
    writeShared({ ai: { providers: { google: { apiKey: '$UNSET_KEY', model: 'gemini-x' }, openai: { apiKey: 'literal' } } } })

    const config = await loadLexaflowConfig({ cwd: tmpDir, requireAiProvider: false })

    expect(config.ai).toMatchObject({ providers: { google: { model: 'gemini-x' }, openai: {} } })
    expect(config.ai?.providers?.google?.apiKey).toBeUndefined()
    expect(config.ai?.providers?.openai?.apiKey).toBeUndefined()
    expect(() => createEngine(config)).not.toThrow()
  })

  it('throws a ConfigError naming the local file for invalid content', async () => {
    writeShared({ ai: { provider: 'google' } })
    writeFileSync(join(tmpDir, 'lexaflow.config.local.json'), '{bad')

    await expect(loadLexaflowConfig({ cwd: tmpDir })).rejects.toThrow(ConfigError)
    await expect(loadLexaflowConfig({ cwd: tmpDir })).rejects.toThrow(/lexaflow\.config\.local/)
  })

  it('throws a ConfigError naming the local file for an invalid ai section', async () => {
    writeShared({ ai: { provider: 'google' } })
    writeLocal({ ai: { providers: { cohere: {} } } })

    await expect(loadLexaflowConfig({ cwd: tmpDir })).rejects.toThrow(/lexaflow\.config\.local\.json: .*\n.*Unknown provider "cohere"/)
  })

  it('keeps the resolved flat ai unchanged through createEngine and does not resolve keys twice', async () => {
    process.env.LITERAL = 'should-not-be-used'
    process.env.KEY_WITH_DOLLAR = '$LITERAL'
    writeShared({ ai: { provider: 'google', providers: { google: { apiKey: '$KEY_WITH_DOLLAR' }, anthropic: { apiKey: '$$LITERAL' } } } })

    const config = await loadLexaflowConfig({ cwd: tmpDir })
    expect(config.ai).toMatchObject({ apiKey: '$LITERAL' })
    const before = structuredClone(config.ai)

    expect(() => createEngine(config)).not.toThrow()
    expect(resolveConfig(config).ai).toEqual(before)
    expect(config.ai).toEqual(before)
  })

  it('keeps an escaped $$ key as a literal through createEngine', async () => {
    writeShared({ ai: { provider: 'anthropic', apiKey: '$$LITERAL' } })
    process.env.LITERAL = 'should-not-be-used'

    const config = await loadLexaflowConfig({ cwd: tmpDir })

    expect(config.ai).toMatchObject({ apiKey: '$LITERAL' })
    expect(resolveConfig(config).ai).toMatchObject({ apiKey: '$LITERAL' })
  })

  describe('without an ai block', () => {
    it('resolves the provider from LEXAFLOW_AI_PROVIDER', async () => {
      writeShared({})
      process.env.LEXAFLOW_AI_PROVIDER = 'anthropic'

      const config = await loadLexaflowConfig({ cwd: tmpDir })

      expect(config.ai).toMatchObject({ provider: 'anthropic', apiKey: 'a-key' })
    })

    it('resolves the provider from the aiProvider option', async () => {
      writeShared({})

      const config = await loadLexaflowConfig({ cwd: tmpDir, aiProvider: 'google' })

      expect(config.ai).toMatchObject({ provider: 'google', apiKey: 'g-key' })
    })

    it('throws AI_PROVIDER_UNRESOLVED and calls onUnresolvedAiProvider', async () => {
      writeShared({})

      await expect(loadLexaflowConfig({ cwd: tmpDir })).rejects.toThrow(/^AI_PROVIDER_UNRESOLVED/)
      const onUnresolvedAiProvider = vi.fn(async () => 'google' as const)
      const config = await loadLexaflowConfig({ cwd: tmpDir, onUnresolvedAiProvider })
      expect(onUnresolvedAiProvider).toHaveBeenCalledOnce()
      expect(config.ai).toMatchObject({ provider: 'google' })
    })

    it('returns an empty ai section with requireAiProvider: false', async () => {
      writeShared({})

      const config = await loadLexaflowConfig({ cwd: tmpDir, requireAiProvider: false })

      expect(config.ai).toMatchObject({ termNotes: {}, review: true })
      expect(() => createEngine(config)).not.toThrow()
    })

    it('keeps ai undefined for other adapters', async () => {
      writeShared({ adapter: 'deepl', deepl: { apiKey: 'd' } })

      const config = await loadLexaflowConfig({ cwd: tmpDir })

      expect(config.ai).toBeUndefined()
    })
  })

  it('names the local file for invalid non-ai fields set there', async () => {
    writeShared({ ai: { provider: 'google' } })
    writeLocal({ outputFormat: 'unknown-format' })

    await expect(loadLexaflowConfig({ cwd: tmpDir })).rejects.toThrow(/outputFormat \(.*lexaflow\.config\.local\.json\):/)
  })

  it('strips keys and skips resolution when the adapter is not ai', async () => {
    delete process.env.UNSET_KEY
    writeShared({ adapter: 'deepl', deepl: { apiKey: 'd' }, ai: { provider: 'google', apiKey: '$UNSET_KEY' } })

    const config = await loadLexaflowConfig({ cwd: tmpDir })

    expect(config.ai).toMatchObject({ provider: 'google', providers: { google: {} } })
    expect(config.ai?.providers?.google?.apiKey).toBeUndefined()
  })
})

describe('resolveConfig with a flat ai section', () => {
  it('accepts a flat ai config passed directly', () => {
    process.env.DIRECT_KEY = 'direct'
    const config = resolveConfig({
      targetLocales: ['de'],
      sourceFiles: ['src/**/*.json'],
      outputFormat: 'vue-i18n',
      adapter: 'ai',
      ai: { provider: 'google', apiKey: '$DIRECT_KEY', model: 'gemini-x' },
    })

    // Key and model resolve with provider selection, when the adapter is built.
    expect(config.ai).toMatchObject({ provider: 'google', apiKey: '$DIRECT_KEY', model: 'gemini-x' })
    expect(() => createEngine(config)).not.toThrow()
    expect(() => resolveAdapter('ai', config)).not.toThrow()
    delete process.env.DIRECT_KEY
  })
})
