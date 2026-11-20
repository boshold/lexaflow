import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Writable } from 'node:stream'
import { createFakeGroupEngine } from '../helpers/group-engine.js'

const mocks = vi.hoisted(() => ({ load: vi.fn(), engine: vi.fn(), picker: vi.fn(), status: vi.fn() }))
vi.mock('@bosdev/lexaflow-library', async importOriginal => ({
  ...await importOriginal<typeof import('@bosdev/lexaflow-library')>(),
  loadLexaflowConfigWithSources: mocks.load,
  loadAiProviderStatus: mocks.status,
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
  it('picks the provider before any work for an interactive command that may need it', async () => {
    Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true })
    Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true })
    const detections = [{ provider: 'openai', kind: 'api', label: 'OpenAI', state: 'ready' }]
    mocks.status.mockResolvedValue({ configDir: '/config/root', selection: null, detections })
    const f = fixture(false)
    mocks.picker.mockImplementation(async () => {
      expect(mocks.engine).not.toHaveBeenCalled()
      return 'openai'
    })
    expect(await f.handlers.translate({})).toBe(0)
    expect(mocks.picker).toHaveBeenCalledExactlyOnceWith(detections, { cwd: '/config/root' })
    expect(mocks.load).toHaveBeenLastCalledWith(expect.objectContaining({ aiProvider: 'openai', requireAiProvider: false }))
    for (const call of mocks.load.mock.calls) expect(call[0]).not.toHaveProperty('onUnresolvedAiProvider')
    mocks.picker.mockResolvedValue(undefined)
    const json = fixture(true)
    expect(await json.handlers.translate({})).toBe(0)
    const prompted = fixture(false)
    expect(await prompted.handlers.translate({})).toBe(130)
    expect(mocks.engine).toHaveBeenCalledTimes(2)
  })
  it('never prompts for check, dry, non-interactive or provider-free runs', async () => {
    Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true })
    Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true })
    mocks.status.mockResolvedValue({ configDir: '/config/root', selection: null, detections: [] })
    for (const options of [{ check: true }, { dry: true }, { nonInteractive: true }, { aiProvider: 'openai' }]) {
      const f = fixture(false)
      expect(await f.handlers.translate(options)).toBe(0)
    }
    const status = fixture(false)
    expect(await status.handlers.status({})).toBe(0)
    expect(mocks.status).not.toHaveBeenCalled()
    expect(mocks.picker).not.toHaveBeenCalled()
  })
})
