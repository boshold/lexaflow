import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { LoadedLexaflowConfig } from '@bosdev/lexaflow-library'
import type { NuxtLexaflowOptions } from '../../src/module.js'

const captured = vi.hoisted(() => {
  const loaded: LoadedLexaflowConfig[] = []
  return { loaded }
})
vi.mock('@bosdev/lexaflow-library', async importOriginal => {
  const actual = await importOriginal<typeof import('@bosdev/lexaflow-library')>()
  return { ...actual, createLoadedEngine: (loaded: LoadedLexaflowConfig) => { captured.loaded.push(loaded); return actual.createLoadedEngine(loaded) } }
})
let setup: ((options: NuxtLexaflowOptions, nuxt: unknown) => Promise<void>) | undefined
vi.mock('@nuxt/kit', () => ({
  useLogger: () => ({ error: vi.fn() }),
  defineNuxtModule: (definition: { setup: typeof setup }) => { setup = definition.setup; return definition },
}))
await import('../../src/module.js')

const dirs: string[] = []
afterEach(() => { captured.loaded.length = 0; for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
function project(files: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), 'lexaflow-nuxt-config-'))
  dirs.push(dir)
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), JSON.stringify(content))
  return dir
}
const nuxt = (rootDir: string) => ({ options: { dev: false, rootDir }, hook: vi.fn() })

describe('nuxt module config loading', () => {
  it('loads lexaflow.config.* and .local from the Nuxt root with inline options on top', async () => {
    const rootDir = project({
      'lexaflow.config.json': { targetLocales: ['de'], sourceFiles: ['locales/*.json'], lockFile: 'shared.lock.json', output: { indent: 4 } },
      'lexaflow.config.local.json': { outputDir: 'local-out' },
    })
    await setup!({ output: { flatKeys: true }, targetLocales: ['fr'] }, nuxt(rootDir))
    const [loaded] = captured.loaded
    expect(loaded?.cwd).toBe(rootDir)
    expect(loaded?.configFiles).toEqual([join(rootDir, 'lexaflow.config.json'), join(rootDir, 'lexaflow.config.local.json')])
    expect(loaded?.config).toMatchObject({ lockFile: 'shared.lock.json', outputDir: 'local-out', targetLocales: ['fr'], outputFormat: 'nuxt-i18n', output: { indent: 4, flatKeys: true } })
  })

  it('keeps the outputFormat of the config file', async () => {
    const rootDir = project({ 'lexaflow.config.json': { targetLocales: ['de'], sourceFiles: [], outputFormat: 'vue-i18n' } })
    await setup!({}, nuxt(rootDir))
    expect(captured.loaded[0]?.config.outputFormat).toBe('vue-i18n')
  })

  it('works without a config file', async () => {
    const rootDir = project({})
    await setup!({ targetLocales: ['de'], sourceFiles: [] }, nuxt(rootDir))
    expect(captured.loaded[0]?.config).toMatchObject({ outputFormat: 'nuxt-i18n', targetLocales: ['de'] })
    expect(captured.loaded[0]?.configFiles).toEqual([])
  })
})
