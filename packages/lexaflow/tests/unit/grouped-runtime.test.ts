import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Writable } from 'node:stream'
import type { LoadConfigOptions } from '@bosdev/lexaflow-library'
import { createFakeGroupEngine } from '../helpers/group-engine.js'

const mocks = vi.hoisted(() => ({ load: vi.fn(), engine: vi.fn(), picker: vi.fn() }))
vi.mock('@bosdev/lexaflow-library', async importOriginal => ({
  ...await importOriginal<typeof import('@bosdev/lexaflow-library')>(),
  loadLexaflowConfigWithSources: mocks.load,
  createLoadedEngine: mocks.engine,
}))
vi.mock('../../src/cli/provider-picker.js', () => ({ pickAiProvider: mocks.picker }))
import { resolveConfig } from '@bosdev/lexaflow-library'
import { createRuntimeHandlers } from '../../src/cli/grouped-runtime.js'
import { createJsonReporter } from '../../src/cli/json-reporter.js'

beforeEach(() => { vi.clearAllMocks() })
const stdinTTY = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY')
const stdoutTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY')
afterEach(() => {
  vi.restoreAllMocks()
  for (const [stream, descriptor] of [[process.stdin, stdinTTY], [process.stdout, stdoutTTY]] as const) {
    if (descriptor) Object.defineProperty(stream, 'isTTY', descriptor)
    else Reflect.deleteProperty(stream, 'isTTY')
  }
})
function fixture(json = true) {
  let stdout = ''
  const reporter = createJsonReporter({ json, isTTY: !json, stdout: new Writable({ write(chunk: Buffer, _encoding, done) { stdout += chunk.toString(); done() } }), stderr: new Writable({ write(_chunk, _encoding, done) { done() } }) })
  const config = resolveConfig({ adapter: 'ai', ai: {}, targetLocales: ['fr'], sourceFiles: [], outputFormat: 'vue-i18n' })
  const loaded = { config, cwd: process.cwd(), configFiles: ['/actual/shared.json', '/actual/local.json'], createAdapter: vi.fn() }
  mocks.load.mockResolvedValue(loaded)
  const engine = createFakeGroupEngine()
  mocks.engine.mockReturnValue(engine)
  return { engine, loaded, handlers: createRuntimeHandlers({ reporter }), output: () => stdout }
}

describe('real grouped CLI bindings', () => {
  it('loads once, preserves exact loader provenance and defers provider readiness for readonly work', async () => {
    const f = fixture()
    expect(await f.handlers.status({ locales: 'fr' })).toBe(0)
    expect(mocks.load).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requireAiProvider: false, cwd: process.cwd() }))
    expect(mocks.engine).toHaveBeenCalledExactlyOnceWith(f.loaded)
    expect(f.loaded.createAdapter).not.toHaveBeenCalled()
  })
  it('retains selected provider/model overrides without requiring readiness before planning', async () => {
    const f = fixture()
    expect(await f.handlers.translate({ provider: 'ai', aiProvider: 'openai', aiModel: 'fake', dry: true })).toBe(0)
    expect(mocks.load).toHaveBeenCalledWith(expect.objectContaining({ aiProvider: 'openai', aiModel: 'fake', overrides: { adapter: 'ai' }, requireAiProvider: false }))
    expect(f.loaded.createAdapter).not.toHaveBeenCalled()
    expect(mocks.picker).not.toHaveBeenCalled()
  })
  it('offers the deferred interactive picker only for an interactive command', async () => {
    Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true })
    Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true })
    const f = fixture(false)
    expect(await f.handlers.translate({})).toBe(0)
    const options: LoadConfigOptions = mocks.load.mock.calls[0]![0]
    expect(options.onUnresolvedAiProvider).toBeTypeOf('function')
    mocks.picker.mockResolvedValue('openai')
    expect(await options.onUnresolvedAiProvider?.([], { configDir: '/config/root' })).toBe('openai')
    expect(mocks.picker).toHaveBeenCalledWith([], { cwd: '/config/root' })
    mocks.picker.mockResolvedValue(undefined)
    await expect(options.onUnresolvedAiProvider?.([], { configDir: '/config/root' })).rejects.toMatchObject({ code: 'CANCELLED', exitCode: 130 })
    const offline = fixture(false)
    await offline.handlers.translate({ nonInteractive: true })
    expect(mocks.load.mock.lastCall?.[0]).not.toHaveProperty('onUnresolvedAiProvider')
  })
})
