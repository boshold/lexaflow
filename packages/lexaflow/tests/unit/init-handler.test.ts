import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdirSync, rmSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { tmpdir } from 'node:os'

vi.mock('@bosdev/lexaflow-library', () => ({
  defineConfig: vi.fn((c: LexaflowConfig) => c),
  detectFramework: vi.fn(() => 'vue-i18n'),
  createLogger: vi.fn(() => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  })),
}))

import type { LexaflowConfig } from '@bosdev/lexaflow-library'
import { detectFramework } from '@bosdev/lexaflow-library'
import { initHandler } from '../../src/cli/commands/init.js'

let testDir: string

describe('initHandler', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    testDir = resolve(tmpdir(), `lexaflow-init-test-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    mkdirSync(testDir, { recursive: true })
    vi.spyOn(process, 'cwd').mockReturnValue(testDir)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    rmSync(testDir, { recursive: true, force: true })
  })

  it('errors in CI mode', async () => {
    const code = await initHandler({ ci: true })
    expect(code).toBe(2)
  })

  it('creates config and example files', async () => {
    const code = await initHandler({})

    expect(code).toBe(0)
    expect(existsSync(resolve(testDir, 'lexaflow.config.ts'))).toBe(true)
    expect(existsSync(resolve(testDir, 'locales/source/common.json'))).toBe(true)
  })

  it('includes commented AI provider config', async () => {
    await initHandler({})

    const { readFileSync } = await import('node:fs')
    const config = readFileSync(resolve(testDir, 'lexaflow.config.ts'), 'utf-8')
    expect(config).toContain("change adapter above to 'ai'")
    expect(config).toContain("//   provider: 'google'")
    expect(config).toContain("//   apiKey: '$GOOGLE_AI_TOKEN'")
    expect(config).toContain("apiKey: '$MISTRAL_AI_TOKEN'")
    expect(existsSync(resolve(testDir, '.env.example'))).toBe(false)
  })

  it('auto-detects framework', async () => {
    vi.mocked(detectFramework).mockReturnValue('i18next')

    const code = await initHandler({})
    expect(code).toBe(0)

    const { readFileSync } = await import('node:fs')
    const config = readFileSync(resolve(testDir, 'lexaflow.config.ts'), 'utf-8')
    expect(config).toContain("outputFormat: 'i18next'")
  })

  it('errors if config already exists', async () => {
    const { writeFileSync } = await import('node:fs')
    writeFileSync(resolve(testDir, 'lexaflow.config.ts'), 'existing')

    const code = await initHandler({})
    expect(code).toBe(2)
  })
})
