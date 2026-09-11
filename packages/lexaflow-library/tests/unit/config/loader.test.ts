import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { tmpdir } from 'node:os'
import { detectFramework, loadLexaflowConfig } from '../../../src/config/loader.js'
import { createEngine } from '../../../src/api/engine.js'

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
