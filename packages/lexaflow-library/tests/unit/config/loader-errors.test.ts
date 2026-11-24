import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { loadLexaflowConfig, loadLexaflowConfigWithSources } from '../../../src/config/loader.js'

const SECRET = 'sk-planted-secret-value-123456'
const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'lexaflow-loader-errors-'))
  dirs.push(dir)
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true })
    writeFileSync(join(dir, name), content)
  }
  return dir
}
async function loadError(cwd: string, configFile?: string): Promise<Error> {
  try { await loadLexaflowConfig({ cwd, configFile, requireAiProvider: false }) }
  catch (error) { if (error instanceof Error) return error }
  throw new Error('expected a load error')
}

describe('config load failures', () => {
  it('rejects an unknown adapter during provider-free config loading', async () => {
    const path = 'lexaflow.config.local.json'
    const cwd = project({
      'lexaflow.config.json': JSON.stringify({ outputFormat: 'i18next', sourceFiles: [], targetLocales: ['fr'] }),
      [path]: JSON.stringify({ adapter: SECRET }),
    })
    const error = await loadError(cwd)
    expect(error.message).toBe(`Invalid lexaflow config:\n  - adapter (${join(cwd, path)}): expected ai, deepl or a custom adapter object`)
  })

  it('names the file and position of a TypeScript syntax error without source text', async () => {
    const cwd = project({ 'lexaflow.config.ts': `export default {\n  deepl: { apiKey: '${SECRET}' },\n  targetLocales: ['de' 'fr'],\n}\n` })
    const error = await loadError(cwd)
    expect(error).toMatchObject({ name: 'ConfigError', code: 'CONFIG_LOAD_FAILED', file: join(cwd, 'lexaflow.config.ts'), line: 3 })
    expect(error.message).toContain(`${join(cwd, 'lexaflow.config.ts')}:3:`)
    expect(error.message).toMatch(/Unexpected token/)
    expect(error.message).not.toContain(SECRET)
    expect(error.cause).toBeInstanceOf(Error)
  })

  it('drops the source excerpt V8 adds to JSON syntax errors', async () => {
    const cwd = project({ 'lexaflow.config.json': `{\n "deepl": { "apiKey": "${SECRET}" },\n "x": \n}` })
    const error = await loadError(cwd)
    expect(error).toMatchObject({ code: 'CONFIG_LOAD_FAILED', file: join(cwd, 'lexaflow.config.json') })
    expect(error.message).toMatch(/not valid JSON|JSON/)
    expect(error.message).not.toContain(SECRET)
    expect(error.message).not.toContain('apiKey')
  })

  it('keeps only the first line of a YAML error', async () => {
    const cwd = project({ 'lexaflow.config.yaml': `deepl:\n  apiKey: ${SECRET}\n   bad: [\n` })
    const error = await loadError(cwd)
    expect(error.message).not.toContain(SECRET)
    expect(error).toMatchObject({ code: 'CONFIG_LOAD_FAILED' })
  })

  it('reports an error thrown while evaluating the config', async () => {
    const cwd = project({ 'lexaflow.config.mjs': `throw new TypeError('team config needs NODE 22')\n` })
    const error = await loadError(cwd)
    expect(error.message).toContain('TypeError: team config needs NODE 22')
  })
})

describe('unsupported config sources', () => {
  const base = { targetLocales: ['de'], sourceFiles: [], outputFormat: 'vue-i18n' }
  const replacement = 'import the shared settings and spread them in lexaflow.config.ts'

  it.each([
    ['extends', { ...base, extends: ['./base.json'] }],
    ['$production', { ...base, $production: { outputDir: 'prod' } }],
    ['$env', { ...base, $env: { staging: { outputDir: 'staging' } } }],
  ])('fails on %s in the shared config instead of ignoring it', async (key, config) => {
    const cwd = project({ 'lexaflow.config.json': JSON.stringify(config), 'base.json': JSON.stringify({ lockFile: 'base.lock.json' }) })
    const error = await loadError(cwd)
    expect(error).toMatchObject({ name: 'ConfigError', code: 'CONFIG_LOAD_FAILED', file: join(cwd, 'lexaflow.config.json') })
    expect(error.message).toContain(`"${key}" is not supported`)
    expect(error.message).toContain(replacement)
  })

  it('fails on an environment section in the local config', async () => {
    const cwd = project({ 'lexaflow.config.json': JSON.stringify(base), 'lexaflow.config.local.json': JSON.stringify({ $development: { outputDir: 'dev' } }) })
    expect(await loadError(cwd)).toMatchObject({ code: 'CONFIG_LOAD_FAILED', file: join(cwd, 'lexaflow.config.local.json'), message: expect.stringContaining('"$development" is not supported') })
  })

  it.each(['.lexaflowrc', '.lexaflowrc.json'])('fails on a %s file next to the config', async rc => {
    const cwd = project({ 'lexaflow.config.json': JSON.stringify(base), [rc]: 'outputDir=from-rc\n' })
    const error = await loadError(cwd)
    expect(error).toMatchObject({ code: 'CONFIG_LOAD_FAILED', file: join(cwd, rc) })
    expect(error.message).toContain('rc files are not loaded')
    expect(error.message).toContain(replacement)
  })

  it('keeps $schema for editor support', async () => {
    const cwd = project({ 'lexaflow.config.json': JSON.stringify({ ...base, $schema: './schema.json' }) })
    expect((await loadLexaflowConfigWithSources({ cwd, requireAiProvider: false })).configFiles).toEqual([join(cwd, 'lexaflow.config.json')])
  })
})

describe('integration overrides and defaults', () => {
  it('deep-merges overrides over the files and puts defaults under them', async () => {
    const cwd = project({ 'lexaflow.config.json': JSON.stringify({ targetLocales: ['de'], sourceFiles: ['a.json'], output: { indent: 4 }, lockFile: 'file.lock.json' }) })
    const loaded = await loadLexaflowConfigWithSources({ cwd, requireAiProvider: false, overrides: { output: { flatKeys: true }, targetLocales: ['fr'] }, defaults: { outputFormat: 'nuxt-i18n', lockFile: 'default.lock.json' } })
    expect(loaded.config.output).toMatchObject({ indent: 4, flatKeys: true })
    expect(loaded.config.targetLocales).toEqual(['fr'])
    expect(loaded.config.outputFormat).toBe('nuxt-i18n')
    expect(loaded.config.lockFile).toBe('file.lock.json')
  })

  it('lets the file win over integration defaults', async () => {
    const cwd = project({ 'lexaflow.config.json': JSON.stringify({ targetLocales: ['de'], sourceFiles: [], outputFormat: 'i18next' }) })
    const loaded = await loadLexaflowConfigWithSources({ cwd, requireAiProvider: false, defaults: { outputFormat: 'nuxt-i18n' } })
    expect(loaded.config.outputFormat).toBe('i18next')
  })
})
