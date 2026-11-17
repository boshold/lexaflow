import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createEngine as createActualEngine } from '../../../lexaflow-library/src/api/engine.js'

// Mock lexaflow-library
const mockEngine = {
  translate: vi.fn(async () => ({ translated: 0, pending: 0, skipped: 0, failed: 0, errors: [], duration: 0 })),
  validate: vi.fn(async () => ({ isValid: true, errors: [] })),
  status: vi.fn(async () => ({ locales: [], totalKeys: 0 })),
  watch: vi.fn(async () => {}),
  stopWatch: vi.fn(),
}

const mockCreateEngine = vi.fn(() => mockEngine)

vi.mock('@bosdev/lexaflow-library', () => ({
  createEngine: mockCreateEngine,
}))

// Mock @nuxt/kit
import type { NuxtLexaflowOptions } from '../../src/module.js'

type MockNuxt = ReturnType<typeof createMockNuxt>
let capturedSetup: ((options: NuxtLexaflowOptions, nuxt: MockNuxt) => Promise<void>) | undefined

vi.mock('@nuxt/kit', () => ({
  defineNuxtModule: vi.fn((definition: { setup: typeof capturedSetup }) => {
    capturedSetup = definition.setup
    return definition
  }),
}))

function createMockNuxt(dev = false) {
  const hooks: Record<string, Function[]> = {}
  return {
    options: { dev },
    hook(name: string, fn: Function) {
      if (!hooks[name]) hooks[name] = []
      hooks[name]!.push(fn)
    },
    async triggerHook(name: string) {
      for (const fn of hooks[name] ?? []) await fn()
    },
    _hooks: hooks,
  }
}

// Import module to trigger defineNuxtModule
await import('../../src/module.js')

describe('lexaflow-nuxt module', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('creates engine with config overrides', async () => {
    const nuxt = createMockNuxt()
    await capturedSetup!({ watchOnDev: true, targetLocales: ['de'] }, nuxt)

    expect(mockCreateEngine).toHaveBeenCalledWith({ targetLocales: ['de'] })
  })

  it('defers DeepL API key readiness through createEngine', async () => {
    process.env.TEST_KEY = 'resolved-key'
    const config = {
      targetLocales: ['de'],
      sourceFiles: ['translations/**/*.json'],
      outputFormat: 'vue-i18n' as const,
      adapter: 'deepl',
      deepl: { apiKey: '$TEST_KEY' },
    }

    expect(() => createActualEngine(config)).not.toThrow()
    delete process.env.TEST_KEY
    const engine = createActualEngine({ ...config, sourceFiles: [] })
    expect(await engine.translate({ check: true })).toMatchObject({ pending: 0 })
    expect(await engine.translate({ dry: true })).toMatchObject({ pending: 0 })
    expect(await engine.status()).toMatchObject({ totalKeys: 0 })
  })

  it('does not pass watchOnDev to createEngine', async () => {
    const nuxt = createMockNuxt()
    await capturedSetup!({ watchOnDev: true, sourceLocale: 'en' }, nuxt)

    const passedConfig = mockCreateEngine.mock.calls[0]![0]
    expect(passedConfig).not.toHaveProperty('watchOnDev')
    expect(passedConfig).toEqual({ sourceLocale: 'en' })
  })

  it('dev mode: registers watch on ready and stopWatch on close', async () => {
    const nuxt = createMockNuxt(true)
    await capturedSetup!({ watchOnDev: true }, nuxt)

    expect(nuxt._hooks['ready']).toHaveLength(1)
    expect(nuxt._hooks['close']).toHaveLength(1)

    await nuxt.triggerHook('ready')
    expect(mockEngine.watch).toHaveBeenCalledOnce()

    await nuxt.triggerHook('close')
    expect(mockEngine.stopWatch).toHaveBeenCalledOnce()
  })

  it('dev mode: watchOnDev=false disables watch', async () => {
    const nuxt = createMockNuxt(true)
    await capturedSetup!({ watchOnDev: false }, nuxt)

    expect(nuxt._hooks['ready']).toBeUndefined()
    expect(nuxt._hooks['close']).toBeUndefined()
  })

  it('production mode: no watch hooks registered', async () => {
    const nuxt = createMockNuxt(false)
    await capturedSetup!({ watchOnDev: true }, nuxt)

    expect(nuxt._hooks['ready']).toBeUndefined()
    expect(nuxt._hooks['close']).toBeUndefined()
  })

  it('registers build:before hook for translate', async () => {
    const nuxt = createMockNuxt()
    await capturedSetup!({ watchOnDev: true }, nuxt)

    expect(nuxt._hooks['build:before']).toHaveLength(1)

    await nuxt.triggerHook('build:before')
    expect(mockEngine.translate).toHaveBeenCalledWith({ ci: true })
  })

  it('dev mode: does NOT register build:before hook', async () => {
    const nuxt = createMockNuxt(true)
    await capturedSetup!({ watchOnDev: true }, nuxt)

    expect(nuxt._hooks['build:before']).toBeUndefined()
  })

  it('uses shared engine instance across hooks', async () => {
    const nuxt = createMockNuxt(false)
    await capturedSetup!({ watchOnDev: true }, nuxt)

    // Only one engine created
    expect(mockCreateEngine).toHaveBeenCalledOnce()

    // build:before registered in prod mode
    await nuxt.triggerHook('build:before')
    expect(mockEngine.translate).toHaveBeenCalledOnce()
  })
})
