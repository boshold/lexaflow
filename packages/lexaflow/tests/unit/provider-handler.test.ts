import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AiProviderStatus, ProviderDetection } from '@bosdev/lexaflow-library'

const mocks = vi.hoisted(() => ({
  log: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
  loadAiProviderStatus: vi.fn(),
  pickAiProvider: vi.fn(),
}))

vi.mock('@bosdev/lexaflow-library', () => ({
  createLogger: vi.fn(() => ({ log: mocks.log, error: mocks.error, warn: mocks.warn, info: vi.fn(), debug: vi.fn() })),
  loadAiProviderStatus: mocks.loadAiProviderStatus,
}))
vi.mock('../../src/cli/provider-picker.js', () => ({ EXIT_CANCELLED: 130, pickAiProvider: mocks.pickAiProvider }))

import { providerHandler, renderProviderTable } from '../../src/cli/commands/provider.js'

const DETECTIONS: ProviderDetection[] = [
  { provider: 'google', kind: 'api', label: 'Gemini API', state: 'missing-key', hint: 'set GOOGLE_AI_TOKEN' },
  { provider: 'claude-code', kind: 'subscription', label: 'Claude subscription', state: 'ready' },
]

const CONTEXT: AiProviderStatus = {
  configDir: '/project',
  selection: { provider: 'claude-code', source: 'local', modelSource: 'default' },
  detections: DETECTIONS,
}

const ttyState = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY }

function setTty(value: boolean): void {
  Object.defineProperty(process.stdin, 'isTTY', { value, configurable: true })
  Object.defineProperty(process.stdout, 'isTTY', { value, configurable: true })
}

function configError(message: string): Error {
  const error = new Error(message)
  error.name = 'ConfigError'
  return error
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.loadAiProviderStatus.mockResolvedValue(CONTEXT)
})

afterEach(() => {
  setTty(ttyState.stdin === true)
  vi.restoreAllMocks()
})

describe('providerHandler', () => {
  it('shows the picker with the current choice and the config dir', async () => {
    setTty(true)
    mocks.pickAiProvider.mockResolvedValue('google')

    expect(await providerHandler({ config: 'custom.json' })).toBe(0)
    expect(mocks.loadAiProviderStatus).toHaveBeenCalledWith({ configFile: 'custom.json' })
    expect(mocks.pickAiProvider).toHaveBeenCalledWith(DETECTIONS, { cwd: '/project', current: 'claude-code' })
  })

  it('omits current when nothing is selected', async () => {
    setTty(true)
    mocks.loadAiProviderStatus.mockResolvedValue({ ...CONTEXT, selection: null })
    mocks.pickAiProvider.mockResolvedValue('google')

    await providerHandler({})
    expect(mocks.pickAiProvider).toHaveBeenCalledWith(DETECTIONS, { cwd: '/project' })
  })

  it('exits 130 when the picker is cancelled', async () => {
    setTty(true)
    mocks.pickAiProvider.mockResolvedValue(undefined)
    expect(await providerHandler({})).toBe(130)
  })

  it('warns when LEXAFLOW_AI_PROVIDER still overrides the choice', async () => {
    setTty(true)
    mocks.loadAiProviderStatus.mockResolvedValue({
      ...CONTEXT,
      selection: { provider: 'codex', source: 'env', modelSource: 'default' },
    })
    mocks.pickAiProvider.mockResolvedValue('google')

    expect(await providerHandler({})).toBe(0)
    expect(mocks.warn).toHaveBeenCalledWith(expect.stringContaining('LEXAFLOW_AI_PROVIDER=codex'))
  })

  it('exits 2 with AI_PICKER_NOT_TTY without --list in a non-TTY, before detecting', async () => {
    setTty(false)

    expect(await providerHandler({})).toBe(2)
    expect(mocks.error).toHaveBeenCalledWith(expect.stringMatching(/^AI_PICKER_NOT_TTY/))
    expect(mocks.loadAiProviderStatus).not.toHaveBeenCalled()
    expect(mocks.pickAiProvider).not.toHaveBeenCalled()
  })

  it('prints the table with --list in a non-TTY', async () => {
    setTty(false)

    expect(await providerHandler({ list: true })).toBe(0)
    const lines = mocks.log.mock.calls.map(call => String(call[0]))
    expect(lines).toEqual(renderProviderTable(DETECTIONS, CONTEXT.selection))
    expect(mocks.pickAiProvider).not.toHaveBeenCalled()
  })

  it('prints detections and selection as JSON with --list --json', async () => {
    setTty(false)
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)

    expect(await providerHandler({ list: true, json: true })).toBe(0)
    expect(JSON.parse(String(write.mock.calls[0]![0]))).toEqual({ detections: DETECTIONS, selection: CONTEXT.selection })
  })

  it('prints a null selection in JSON', async () => {
    mocks.loadAiProviderStatus.mockResolvedValue({ ...CONTEXT, selection: null })
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)

    await providerHandler({ list: true, json: true })
    expect(JSON.parse(String(write.mock.calls[0]![0]))).toMatchObject({ selection: null })
  })

  it('prints detections, then the selection error, and exits 2 with --list', async () => {
    mocks.loadAiProviderStatus.mockResolvedValue({ ...CONTEXT, selection: null, selectionError: 'AI_PROVIDER_UNKNOWN: "nope"' })

    expect(await providerHandler({ list: true })).toBe(2)
    expect(mocks.log.mock.calls.map(call => String(call[0]))).toEqual(renderProviderTable(DETECTIONS, null))
    expect(mocks.error).toHaveBeenCalledWith('AI_PROVIDER_UNKNOWN: "nope"')
    expect(mocks.error.mock.invocationCallOrder[0]).toBeGreaterThan(mocks.log.mock.invocationCallOrder.at(-1)!)
  })

  it('adds the selection error to JSON and exits 2', async () => {
    mocks.loadAiProviderStatus.mockResolvedValue({ ...CONTEXT, selection: null, selectionError: 'AI_PROVIDER_UNKNOWN: "nope"' })
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)

    expect(await providerHandler({ list: true, json: true })).toBe(2)
    expect(JSON.parse(String(write.mock.calls[0]![0]))).toEqual({
      detections: DETECTIONS,
      selection: null,
      error: 'AI_PROVIDER_UNKNOWN: "nope"',
    })
  })

  it('warns about a selection error and still shows the picker', async () => {
    setTty(true)
    mocks.loadAiProviderStatus.mockResolvedValue({ ...CONTEXT, selection: null, selectionError: 'AI_PROVIDER_UNKNOWN: "nope"' })
    mocks.pickAiProvider.mockResolvedValue('google')

    expect(await providerHandler({})).toBe(0)
    expect(mocks.warn).toHaveBeenCalledWith('AI_PROVIDER_UNKNOWN: "nope"')
    expect(mocks.pickAiProvider).toHaveBeenCalledWith(DETECTIONS, { cwd: '/project' })
  })

  it('exits 2 on config errors', async () => {
    mocks.loadAiProviderStatus.mockRejectedValue(configError('AI_PROVIDER_UNKNOWN: bad'))

    expect(await providerHandler({ list: true })).toBe(2)
    expect(mocks.error).toHaveBeenCalledWith('AI_PROVIDER_UNKNOWN: bad')
  })
})

describe('renderProviderTable', () => {
  it('lists provider, kind, state, hint and the current selection with its source', () => {
    expect(renderProviderTable(DETECTIONS, CONTEXT.selection)).toEqual([
      'Provider     Kind          State        Hint',
      'google       api           missing-key  set GOOGLE_AI_TOKEN',
      'claude-code  subscription  ready',
      '',
      'Current: claude-code (local)',
    ])
    expect(renderProviderTable(DETECTIONS, null).at(-1)).toBe('Current: none')
  })
})
