import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const debug = vi.hoisted(() => vi.fn())

vi.mock('../../../src/utils/logger.js', () => ({
  createLogger: vi.fn(() => ({ debug, info: vi.fn(), warn: vi.fn(), error: vi.fn(), log: vi.fn() })),
}))

vi.mock('../../../src/adapters/ai/detect.js', () => ({ detectAiProviders: vi.fn(async () => []) }))

import { loadLexaflowConfig } from '../../../src/config/loader.js'

describe('loadLexaflowConfig selection logging', () => {
  let dir: string
  const originalEnv = process.env

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lexaflow-debug-'))
    process.env = { ...originalEnv, MISTRAL_AI_TOKEN: 'm-key', LEXAFLOW_AI_PROVIDER: 'mistral' }
    writeFileSync(join(dir, 'lexaflow.config.json'), JSON.stringify({
      targetLocales: ['de'],
      sourceFiles: ['src/**/*.json'],
      outputFormat: 'vue-i18n',
      adapter: 'ai',
      ai: { provider: 'google' },
    }))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
    process.env = originalEnv
  })

  it('logs the selected provider and its source at debug level', async () => {
    await loadLexaflowConfig({ cwd: dir })

    expect(debug).toHaveBeenCalledWith('AI provider: mistral (env)')
  })

  it('logs picker as the source for a picked provider', async () => {
    delete process.env.LEXAFLOW_AI_PROVIDER
    writeFileSync(join(dir, 'lexaflow.config.json'), JSON.stringify({
      targetLocales: ['de'],
      sourceFiles: ['src/**/*.json'],
      outputFormat: 'vue-i18n',
      adapter: 'ai',
    }))

    await loadLexaflowConfig({ cwd: dir, onUnresolvedAiProvider: async () => 'mistral' })

    expect(debug).toHaveBeenCalledWith('AI provider: mistral (picker)')
  })
})
