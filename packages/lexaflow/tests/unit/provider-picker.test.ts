import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ConfigError } from '@bosdev/lexaflow-library'
import type { ProviderDetection } from '@bosdev/lexaflow-library'

const consolaMock = vi.hoisted(() => {
  const mock = {
    prompt: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    success: vi.fn(),
    withTag: vi.fn(),
  }
  mock.withTag.mockImplementation(() => mock)
  return mock
})

vi.mock('consola', () => ({ consola: consolaMock }))

import {
  ensureLocalConfigIgnored,
  pickAiProvider,
  saveLocalProvider,
  stateText,
} from '../../src/cli/provider-picker.js'

const CANCEL = Symbol.for('cancel')

const DETECTIONS: ProviderDetection[] = [
  { provider: 'google', kind: 'api', label: 'Gemini API', state: 'ready' },
  { provider: 'mistral', kind: 'api', label: 'Mistral API', state: 'missing-key', hint: 'set MISTRAL_AI_TOKEN' },
  { provider: 'anthropic', kind: 'api', label: 'Anthropic API', state: 'missing-key', hint: 'set ANTHROPIC_API_KEY' },
  { provider: 'openai', kind: 'api', label: 'OpenAI API', state: 'missing-key', hint: 'set OPENAI_API_KEY' },
  { provider: 'claude-code', kind: 'subscription', label: 'Claude subscription', state: 'ready' },
  {
    provider: 'codex',
    kind: 'subscription',
    label: 'ChatGPT subscription',
    state: 'missing-sdk',
    hint: 'pnpm add -D @openai/codex-sdk',
  },
]

function gitInit(dir: string): void {
  execFileSync('git', ['init', '-q'], { cwd: dir })
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'))
}

let dir: string

beforeEach(() => {
  vi.clearAllMocks()
  consolaMock.withTag.mockImplementation(() => consolaMock)
  dir = mkdtempSync(join(tmpdir(), 'lexaflow-picker-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('stateText', () => {
  it('describes every state in words', () => {
    const env = { GOOGLE_AI_TOKEN: 'g' }
    expect(DETECTIONS.map(detection => stateText(detection, env))).toEqual([
      'GOOGLE_AI_TOKEN found',
      'no key (set MISTRAL_AI_TOKEN)',
      'no key (set ANTHROPIC_API_KEY)',
      'no key (set OPENAI_API_KEY)',
      'ready',
      'SDK not installed (pnpm add -D @openai/codex-sdk)',
    ])
    expect(stateText(DETECTIONS[0]!, {})).toBe('key configured')
    expect(stateText({ ...DETECTIONS[4]!, state: 'not-logged-in', hint: 'run "claude", then /login' }))
      .toBe('not logged in (run "claude", then /login)')
    expect(stateText({ ...DETECTIONS[4]!, state: 'missing-cli', hint: 'x' })).toBe('CLI not found (x)')
    expect(stateText({ ...DETECTIONS[4]!, state: 'unknown', hint: 'y' })).toBe('login state unknown (y)')
  })
})

describe('pickAiProvider', () => {
  it('shows one row per provider with name, label and state', async () => {
    consolaMock.prompt.mockResolvedValueOnce('google').mockResolvedValueOnce(false)

    await pickAiProvider(DETECTIONS, { cwd: dir, env: {} })

    const [message, options] = consolaMock.prompt.mock.calls[0]!
    expect(message).toBe('Which AI provider should lexaflow use?')
    expect(options).toMatchObject({ type: 'select', cancel: 'symbol', initial: 'google' })
    expect(options.options).toHaveLength(6)
    expect(options.options[5]).toEqual({
      value: 'codex',
      label: expect.stringMatching(/^codex\s+ChatGPT subscription\s+SDK not installed \(pnpm add -D @openai\/codex-sdk\)$/),
    })
  })

  it('preselects and marks the current provider', async () => {
    consolaMock.prompt.mockResolvedValueOnce('claude-code').mockResolvedValueOnce(false)
    await pickAiProvider(DETECTIONS, { cwd: dir, current: 'claude-code' })
    const options = consolaMock.prompt.mock.calls[0]![1]
    expect(options).toMatchObject({ initial: 'claude-code' })
    expect(options.options[4].label).toMatch(/ready \(current\)$/)
    expect(options.options.filter((row: { label: string }) => row.label.includes('(current)'))).toHaveLength(1)
  })

  it('accepts an unknown row with a warning', async () => {
    const detections: ProviderDetection[] = DETECTIONS.map(detection =>
      detection.provider === 'codex' ? { ...detection, state: 'unknown', hint: 'could not confirm' } : detection)
    consolaMock.prompt.mockResolvedValueOnce('codex').mockResolvedValueOnce(false)

    expect(await pickAiProvider(detections, { cwd: dir })).toBe('codex')
    expect(consolaMock.prompt).toHaveBeenCalledTimes(2)
    expect(consolaMock.prompt.mock.calls[1]![1]).toMatchObject({ type: 'confirm' })
    expect(consolaMock.warn).toHaveBeenCalledWith(expect.stringContaining('Could not confirm the ChatGPT subscription login'))
  })

  it('prints the hint and asks again when a non-ready row is chosen', async () => {
    consolaMock.prompt
      .mockResolvedValueOnce('codex')
      .mockResolvedValueOnce('claude-code')
      .mockResolvedValueOnce(false)

    const picked = await pickAiProvider(DETECTIONS, { cwd: dir })

    expect(picked).toBe('claude-code')
    expect(consolaMock.warn).toHaveBeenCalledWith(expect.stringContaining('pnpm add -D @openai/codex-sdk'))
    expect(consolaMock.prompt.mock.calls[1]![1]).toMatchObject({ type: 'select', initial: 'codex' })
  })

  it('returns undefined and writes nothing when the select is cancelled', async () => {
    consolaMock.prompt.mockResolvedValueOnce(CANCEL)
    expect(await pickAiProvider(DETECTIONS, { cwd: dir })).toBeUndefined()
    expect(consolaMock.prompt).toHaveBeenCalledOnce()
    expect(existsSync(join(dir, 'lexaflow.config.local.json'))).toBe(false)
  })

  it('returns undefined and writes nothing when the save confirm is cancelled', async () => {
    consolaMock.prompt.mockResolvedValueOnce('google').mockResolvedValueOnce(CANCEL)
    expect(await pickAiProvider(DETECTIONS, { cwd: dir })).toBeUndefined()
    expect(existsSync(join(dir, 'lexaflow.config.local.json'))).toBe(false)
  })

  it('asks to save with default yes and returns the provider without writing on no', async () => {
    consolaMock.prompt.mockResolvedValueOnce('google').mockResolvedValueOnce(false)

    expect(await pickAiProvider(DETECTIONS, { cwd: dir })).toBe('google')
    expect(consolaMock.prompt.mock.calls[1]).toEqual([
      'Save as your default for this project?',
      { type: 'confirm', initial: true, cancel: 'symbol' },
    ])
    expect(existsSync(join(dir, 'lexaflow.config.local.json'))).toBe(false)
  })

  it('saves the choice and ignores the local config in a git repo', async () => {
    gitInit(dir)
    consolaMock.prompt.mockResolvedValueOnce('claude-code').mockResolvedValueOnce(true)

    expect(await pickAiProvider(DETECTIONS, { cwd: dir })).toBe('claude-code')
    expect(readJson(join(dir, 'lexaflow.config.local.json'))).toEqual({ ai: { provider: 'claude-code' } })
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toBe('lexaflow.config.local.*\n')
  })

  it('still ignores local config files when a non-JSON local config exists', async () => {
    gitInit(dir)
    writeFileSync(join(dir, 'lexaflow.config.local.ts'), 'export default {}')
    consolaMock.prompt.mockResolvedValueOnce('google').mockResolvedValueOnce(true)

    expect(await pickAiProvider(DETECTIONS, { cwd: dir })).toBe('google')
    expect(existsSync(join(dir, 'lexaflow.config.local.json'))).toBe(false)
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toBe('lexaflow.config.local.*\n')
  })
})

describe('saveLocalProvider', () => {
  it.each(['cjs', 'cts', 'jsonc', 'json5', 'yaml', 'toml'])('does not write JSON next to a .%s local config', (extension) => {
    writeFileSync(join(dir, `lexaflow.config.local.${extension}`), '')

    expect(saveLocalProvider(dir, 'codex')).toBeUndefined()
    expect(existsSync(join(dir, 'lexaflow.config.local.json'))).toBe(false)
  })

  it('updates ai.provider and preserves other keys', () => {
    const path = join(dir, 'lexaflow.config.local.json')
    writeFileSync(path, JSON.stringify({ targetLocales: ['de'], ai: { provider: 'google', batchSize: 10 } }))

    expect(saveLocalProvider(dir, 'codex')).toBe(path)
    expect(readJson(path)).toEqual({ targetLocales: ['de'], ai: { provider: 'codex', batchSize: 10 } })
  })

  it.each(['ts', 'mts', 'js', 'mjs'])('writes nothing when lexaflow.config.local.%s exists', extension => {
    writeFileSync(join(dir, `lexaflow.config.local.${extension}`), 'export default {}')

    expect(saveLocalProvider(dir, 'codex')).toBeUndefined()
    expect(existsSync(join(dir, 'lexaflow.config.local.json'))).toBe(false)
    expect(consolaMock.info).toHaveBeenCalledWith(expect.stringContaining(`ai: { provider: 'codex' }`))
  })

  it('refuses to overwrite invalid JSON with a ConfigError', () => {
    const path = join(dir, 'lexaflow.config.local.json')
    writeFileSync(path, '[1')
    expect(() => saveLocalProvider(dir, 'codex')).toThrow(ConfigError)
    expect(() => saveLocalProvider(dir, 'codex')).toThrow(/Cannot update lexaflow.config.local.json/)
    writeFileSync(path, '[1]')
    expect(() => saveLocalProvider(dir, 'codex')).toThrow(ConfigError)
    writeFileSync(path, '[1')
    expect(readFileSync(path, 'utf8')).toBe('[1')
  })
})

describe('ensureLocalConfigIgnored', () => {
  it('does nothing outside a git repo', () => {
    expect(ensureLocalConfigIgnored(dir)).toBe(false)
    expect(existsSync(join(dir, '.gitignore'))).toBe(false)
  })

  it('appends once, after existing content without a trailing newline', () => {
    gitInit(dir)
    writeFileSync(join(dir, '.gitignore'), 'node_modules')

    expect(ensureLocalConfigIgnored(dir)).toBe(true)
    expect(ensureLocalConfigIgnored(dir)).toBe(false)
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toBe('node_modules\nlexaflow.config.local.*\n')
    expect(consolaMock.info).toHaveBeenCalledTimes(1)
  })

  it('appends only once when the local file is already committed', () => {
    gitInit(dir)
    writeFileSync(join(dir, 'lexaflow.config.local.json'), '{}')
    execFileSync('git', ['add', 'lexaflow.config.local.json'], { cwd: dir })

    expect(ensureLocalConfigIgnored(dir)).toBe(true)
    expect(ensureLocalConfigIgnored(dir)).toBe(false)
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toBe('lexaflow.config.local.*\n')
  })

  it('leaves .gitignore alone when another pattern already ignores the file', () => {
    gitInit(dir)
    writeFileSync(join(dir, '.gitignore'), '*.local.json\n')

    expect(ensureLocalConfigIgnored(dir)).toBe(false)
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toBe('*.local.json\n')
  })
})
