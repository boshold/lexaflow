import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentError } from '../../../../src/adapters/ai/agent/errors.js'
import { detectAiProviders } from '../../../../src/adapters/ai/detect.js'
import { detectPackageManager, installHint } from '../../../../src/utils/package-manager.js'
import { PROVIDER_INFO } from '../../../../src/adapters/ai/provider-info.js'
import type { AiProvider, ProviderDetection } from '../../../../src/types/config.js'

const runners = vi.hoisted(() => ({
  claude: { preflight: vi.fn(async () => {}), run: vi.fn() },
  codex: { preflight: vi.fn(async () => {}), run: vi.fn() },
}))

vi.mock('../../../../src/adapters/ai/agent/claude-code.js', () => ({ createClaudeCodeRunner: () => runners.claude }))
vi.mock('../../../../src/adapters/ai/agent/codex.js', () => ({ createCodexRunner: () => runners.codex }))

function byProvider(detections: ProviderDetection[], provider: AiProvider): ProviderDetection {
  const found = detections.find(detection => detection.provider === provider)
  if (!found) throw new Error(`missing detection for ${provider}`)
  return found
}

describe('detectAiProviders', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lexaflow-detect-'))
    writeFileSync(join(dir, 'pnpm-lock.yaml'), '')
    runners.claude.preflight.mockReset().mockResolvedValue(undefined)
    runners.codex.preflight.mockReset().mockResolvedValue(undefined)
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('returns one entry per provider in PROVIDER_INFO order with labels and kinds', async () => {
    const detections = await detectAiProviders(undefined, {}, { cwd: dir })

    expect(detections.map(detection => detection.provider)).toEqual(Object.keys(PROVIDER_INFO))
    for (const detection of detections) {
      expect(detection.label).toBe(PROVIDER_INFO[detection.provider].label)
      expect(detection.kind).toBe(PROVIDER_INFO[detection.provider].kind)
    }
  })

  it('marks API providers ready from env keys and missing-key with the env var name otherwise', async () => {
    const detections = await detectAiProviders(undefined, { GOOGLE_AI_TOKEN: 'g', OPENAI_API_KEY: '' }, { cwd: dir })

    expect(byProvider(detections, 'google')).toEqual({ provider: 'google', kind: 'api', label: 'Gemini API', state: 'ready' })
    expect(byProvider(detections, 'openai')).toMatchObject({ state: 'missing-key', hint: 'set OPENAI_API_KEY' })
    expect(byProvider(detections, 'mistral')).toMatchObject({ state: 'missing-key', hint: 'set MISTRAL_AI_TOKEN' })
  })

  it('uses configured keys, resolving env references', async () => {
    const ai = {
      providers: {
        anthropic: { apiKey: 'literal' },
        openai: { apiKey: '$MY_OPENAI' },
        mistral: { apiKey: '$UNSET_MISTRAL' },
      },
    }
    const detections = await detectAiProviders(ai, { MY_OPENAI: 'o' }, { cwd: dir })

    expect(byProvider(detections, 'anthropic').state).toBe('ready')
    expect(byProvider(detections, 'openai').state).toBe('ready')
    expect(byProvider(detections, 'mistral')).toMatchObject({ state: 'missing-key', hint: 'set UNSET_MISTRAL' })
  })

  it('reads the legacy apiKey shorthand for its provider', async () => {
    const detections = await detectAiProviders({ provider: 'anthropic', apiKey: 'k' }, {}, { cwd: dir })
    expect(byProvider(detections, 'anthropic').state).toBe('ready')
  })

  it('marks subscription providers ready when the runner preflight passes', async () => {
    const detections = await detectAiProviders(undefined, {}, { cwd: dir })

    expect(byProvider(detections, 'claude-code')).toEqual({
      provider: 'claude-code',
      kind: 'subscription',
      label: 'Claude subscription',
      state: 'ready',
    })
    expect(byProvider(detections, 'codex').state).toBe('ready')
    expect(runners.claude.preflight).toHaveBeenCalledOnce()
    expect(runners.codex.preflight).toHaveBeenCalledOnce()
    expect(runners.claude.run).not.toHaveBeenCalled()
    expect(runners.codex.run).not.toHaveBeenCalled()
  })

  it.each([
    ['sdk-missing', 'missing-sdk', 'pnpm add -D @anthropic-ai/claude-agent-sdk'],
    ['cli-missing', 'missing-cli', 'reinstall @anthropic-ai/claude-agent-sdk: pnpm add -D @anthropic-ai/claude-agent-sdk'],
    ['auth', 'not-logged-in', 'run "claude", then /login'],
    ['transient', 'unknown', 'could not confirm the login; run "claude", then /login'],
  ] as const)('maps claude-code %s errors to %s', async (kind, state, hint) => {
    runners.claude.preflight.mockRejectedValue(new AgentError(kind, 'x'))
    const detections = await detectAiProviders(undefined, {}, { cwd: dir })
    expect(byProvider(detections, 'claude-code')).toMatchObject({ state, hint })
  })

  it('gives the codex login command and maps unexpected errors to unknown', async () => {
    runners.codex.preflight.mockRejectedValue(new AgentError('auth', 'x'))
    expect(byProvider(await detectAiProviders(undefined, {}, { cwd: dir }), 'codex'))
      .toMatchObject({ state: 'not-logged-in', hint: 'run "codex login"' })

    runners.codex.preflight.mockRejectedValue(new Error('boom'))
    expect(byProvider(await detectAiProviders(undefined, {}, { cwd: dir }), 'codex').state).toBe('unknown')
  })

  it('runs subscription checks in parallel and yields unknown on timeout', async () => {
    vi.useFakeTimers()
    try {
      runners.claude.preflight.mockReturnValue(new Promise(() => {}))
      runners.codex.preflight.mockReturnValue(new Promise(() => {}))
      const pending = detectAiProviders(undefined, {}, { cwd: dir })
      await vi.advanceTimersByTimeAsync(10_000)
      const detections = await pending

      expect(runners.claude.preflight).toHaveBeenCalledOnce()
      expect(runners.codex.preflight).toHaveBeenCalledOnce()
      expect(byProvider(detections, 'claude-code')).toMatchObject({ state: 'unknown' })
      expect(byProvider(detections, 'codex')).toMatchObject({ state: 'unknown', hint: expect.stringContaining('codex login') })
    } finally {
      vi.useRealTimers()
    }
  })

  it('accepts an injected preflight', async () => {
    const preflight = vi.fn(async (provider: AiProvider) => {
      if (provider === 'codex') throw new AgentError('sdk-missing', 'x')
    })
    const detections = await detectAiProviders(undefined, {}, { cwd: dir, preflight })

    expect(byProvider(detections, 'claude-code').state).toBe('ready')
    expect(byProvider(detections, 'codex')).toMatchObject({ state: 'missing-sdk', hint: 'pnpm add -D @openai/codex-sdk' })
    expect(runners.claude.preflight).not.toHaveBeenCalled()
  })
})

describe('installHint', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lexaflow-pm-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it.each([
    ['pnpm-lock.yaml', 'pnpm add -D pkg'],
    ['package-lock.json', 'npm i -D pkg'],
    ['yarn.lock', 'yarn add -D pkg'],
    ['bun.lock', 'bun add -d pkg'],
    ['bun.lockb', 'bun add -d pkg'],
  ])('uses the package manager of %s', (lockfile, expected) => {
    writeFileSync(join(dir, lockfile), '')
    expect(installHint('pkg', dir)).toBe(expected)
  })

  it('finds the lockfile in a parent directory', () => {
    writeFileSync(join(dir, 'yarn.lock'), '')
    const nested = mkdtempSync(join(dir, 'nested-'))
    expect(detectPackageManager(nested)).toBe('yarn')
  })
})
