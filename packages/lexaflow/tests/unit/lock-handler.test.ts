import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { LexaflowConfig, LexaflowEngine, MergeLocksResult } from '@bosdev/lexaflow-library'

const logger = vi.hoisted(() => ({ log: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }))

vi.mock('@bosdev/lexaflow-library', () => ({
  createEngine: vi.fn(),
  loadLexaflowConfig: vi.fn(),
  createLogger: vi.fn(() => logger),
}))

import { createEngine, loadLexaflowConfig } from '@bosdev/lexaflow-library'
import { lockMergeHandler, parseLockSource } from '../../src/cli/commands/lock.js'

const mockLoadConfig = vi.mocked(loadLexaflowConfig)
const mockCreateEngine = vi.mocked(createEngine)

function mockEngine(mergeLocks: LexaflowEngine['mergeLocks']): LexaflowEngine {
  return {
    translate: vi.fn(),
    validate: vi.fn(),
    status: vi.fn(),
    adopt: vi.fn(),
    mergeLocks: vi.fn(mergeLocks),
    watch: vi.fn(),
    stopWatch: vi.fn(),
  }
}

const result: MergeLocksResult = { added: 5, unchanged: 1, conflicts: ['shop::cart::::'], written: true }

describe('parseLockSource', () => {
  it('splits at the last "=" and allows an empty root namespace', () => {
    expect(parseLockSource('old/main.lock.json=')).toEqual({ file: 'old/main.lock.json', namespace: '' })
    expect(parseLockSource('a=b.json=shop')).toEqual({ file: 'a=b.json', namespace: 'shop' })
    expect(parseLockSource('main.lock.json')).toBeUndefined()
    expect(parseLockSource('=shop')).toBeUndefined()
  })
})

describe('lockMergeHandler', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockLoadConfig.mockResolvedValue({} as LexaflowConfig)
  })

  it('merges the sources and prints counts and conflicts', async () => {
    const engine = mockEngine(async () => result)
    mockCreateEngine.mockReturnValue(engine)

    const code = await lockMergeHandler({ sources: ['main.lock.json=', 'shop.lock.json=shop'], dry: true })

    expect(code).toBe(0)
    expect(mockLoadConfig).toHaveBeenCalledWith({ configFile: undefined, requireAiProvider: false })
    expect(engine.mergeLocks).toHaveBeenCalledWith({
      sources: [{ file: 'main.lock.json', namespace: '' }, { file: 'shop.lock.json', namespace: 'shop' }],
      dry: true,
    })
    expect(logger.log).toHaveBeenCalledWith('5 entries added, 1 unchanged, 1 conflicting')
    expect(logger.warn).toHaveBeenCalledWith('Kept existing entry for shop::cart::::; the merged lock has a different one')
    expect(logger.log).toHaveBeenCalledWith('Dry run: lock not written')
  })

  it('returns 2 for a source without "="', async () => {
    expect(await lockMergeHandler({ sources: ['main.lock.json'] })).toBe(2)
    expect(mockCreateEngine).not.toHaveBeenCalled()
  })

  it('returns 2 with one line for usage errors', async () => {
    const error = new Error('lock merge: missing.lock.json does not exist')
    error.name = 'UsageError'
    mockCreateEngine.mockReturnValue(mockEngine(async () => {
      throw error
    }))

    expect(await lockMergeHandler({ sources: ['missing.lock.json=shop'] })).toBe(2)
    expect(logger.error).toHaveBeenCalledWith(error.message)
  })
})
