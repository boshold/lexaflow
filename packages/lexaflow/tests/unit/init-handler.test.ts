import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { tmpdir } from 'node:os'

vi.mock('@bosdev/lexaflow-library', async importOriginal => ({
  ...await importOriginal<typeof import('@bosdev/lexaflow-library')>(),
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
import { LexaflowConfigSchema, detectFramework } from '@bosdev/lexaflow-library'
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

  it('uses the default {{ }} interpolation in the example source', async () => {
    await initHandler({})

    const source = JSON.parse(readFileSync(resolve(testDir, 'locales/source/common.json'), 'utf-8'))
    expect(source['app.welcome']).toBe('Welcome to {{name}}')
  })

  it('includes commented AI provider config', async () => {
    await initHandler({})

    const config = readFileSync(resolve(testDir, 'lexaflow.config.ts'), 'utf-8')
    expect(config).toContain("change adapter above to 'ai' (the deepl block can stay)")
    expect(config).toContain('provider may be omitted so each developer chooses')
    for (const provider of ['google', 'mistral', 'anthropic', 'openai', 'claude-code', 'codex']) {
      expect(config).toContain(`//     '${provider}': {`)
    }
    expect(config).toContain("apiKey: '$GOOGLE_AI_TOKEN'")
    expect(config).toContain("apiKey: '$MISTRAL_AI_TOKEN'")
    expect(config).toContain("apiKey: '$ANTHROPIC_API_KEY'")
    expect(config).toContain("apiKey: '$OPENAI_API_KEY'")
    expect(existsSync(resolve(testDir, '.env.example'))).toBe(false)
  })

  it('passes schema validation once the ai block is uncommented', async () => {
    await initHandler({})

    const source = readFileSync(resolve(testDir, 'lexaflow.config.ts'), 'utf-8')
    const uncommented = source
      .replace(/^ {2}\/\/ (?!To translate)/gm, '  ')
      .replace("adapter: 'deepl'", "adapter: 'ai'")
      .replace(/^import .*$/m, '')
      .replace('export default defineConfig(', 'return (')
    const config: unknown = new Function(uncommented)()

    const result = LexaflowConfigSchema.safeParse(config)
    expect(result.error).toBeUndefined()
    expect(result.data?.adapter).toBe('ai')
    expect(Object.keys(result.data?.ai?.providers ?? {})).toEqual(['google', 'mistral', 'anthropic', 'openai', 'claude-code', 'codex'])
    expect(result.data?.ai?.provider).toBeUndefined()
  })

  it('git-ignores the local config once in a git repo', async () => {
    execFileSync('git', ['init', '-q'], { cwd: testDir })

    expect(await initHandler({})).toBe(0)
    rmSync(resolve(testDir, 'lexaflow.config.ts'))
    expect(await initHandler({})).toBe(0)

    const lines = readFileSync(resolve(testDir, '.gitignore'), 'utf-8').split('\n')
    expect(lines.filter(line => line === 'lexaflow.config.local.*')).toHaveLength(1)
  })

  it('registers the lock merge driver once in a git repo', async () => {
    execFileSync('git', ['init', '-q'], { cwd: testDir })

    expect(await initHandler({})).toBe(0)
    rmSync(resolve(testDir, 'lexaflow.config.ts'))
    expect(await initHandler({})).toBe(0)

    expect(readFileSync(resolve(testDir, '.gitattributes'), 'utf-8')).toBe('.lexaflow-lock.json merge=lexaflow\n')
    expect(execFileSync('git', ['config', 'merge.lexaflow.driver'], { cwd: testDir, encoding: 'utf8' }).trim())
      .toBe('pnpm exec lexaflow lock merge-driver %O %A %B')
  })

  it('ignores only transient transaction evidence and keeps project files visible', async () => {
    execFileSync('git', ['init', '-q'], { cwd: testDir })
    expect(await initHandler({})).toBe(0)
    const id = '12345678-1234-1234-1234-123456789012'
    for (const file of ['out.json.lexaflow-transaction.json', `out.json.lexaflow-${id}.stage`, `out.json.lexaflow-${id}.backup`, `out.json.lexaflow-write.${id}.stage`]) {
      writeFileSync(resolve(testDir, file), 'test')
      expect(spawnSync('git', ['check-ignore', '-q', file], { cwd: testDir }).status).toBe(0)
    }
    mkdirSync(resolve(testDir, 'out.json.lexaflow-write'))
    expect(spawnSync('git', ['check-ignore', '-q', 'out.json.lexaflow-write/'], { cwd: testDir }).status).toBe(0)
    for (const file of ['.lexaflow-lock.json', 'lexaflow.config.ts', 'out.json']) {
      expect(spawnSync('git', ['check-ignore', '-q', file], { cwd: testDir }).status).toBe(1)
    }
  })

  it('git-ignores the local calibration and batch state next to any lock file', async () => {
    execFileSync('git', ['init', '-q'], { cwd: testDir })
    expect(await initHandler({})).toBe(0)
    mkdirSync(resolve(testDir, 'i18n'))
    for (const file of ['.lexaflow-calibration.json', 'i18n/.lexaflow-calibration.json', '.lexaflow-batch.json', 'i18n/.lexaflow-batch.json', 'i18n/lock.json.lexaflow-provider-pending']) {
      writeFileSync(resolve(testDir, file), '{}')
      expect(spawnSync('git', ['check-ignore', '-q', file], { cwd: testDir }).status).toBe(0)
    }
  })

  it('does not create .gitignore outside a git repo', async () => {
    await initHandler({})
    expect(existsSync(resolve(testDir, '.gitignore'))).toBe(false)
  })

  it('auto-detects framework', async () => {
    vi.mocked(detectFramework).mockReturnValue('i18next')

    const code = await initHandler({})
    expect(code).toBe(0)

    const config = readFileSync(resolve(testDir, 'lexaflow.config.ts'), 'utf-8')
    expect(config).toContain("outputFormat: 'i18next'")
  })

  it('errors if config already exists', async () => {
    writeFileSync(resolve(testDir, 'lexaflow.config.ts'), 'existing')

    const code = await initHandler({})
    expect(code).toBe(2)
  })

  it.each(['lexaflow.config.mts', 'lexaflow.config.js', 'lexaflow.config.json'])('errors if %s already exists', async (name) => {
    writeFileSync(resolve(testDir, name), 'existing')
    expect(await initHandler({})).toBe(2)
    expect(existsSync(resolve(testDir, 'lexaflow.config.ts'))).toBe(false)
  })
})
