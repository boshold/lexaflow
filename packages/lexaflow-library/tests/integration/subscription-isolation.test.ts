import { constants } from 'node:fs'
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Codex } from '@openai/codex-sdk'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createCodexRunner } from '../../src/adapters/ai/agent/codex.js'
import { createClaudeCodeRunner } from '../../src/adapters/ai/agent/claude-code.js'
import type { AgentRunRequest } from '../../src/adapters/ai/agent/language-model.js'

const fixtureParent = fileURLToPath(new URL('../.tmp/subscription-isolation/', import.meta.url))
const pidRecord = z.object({ pid: z.number().int().positive() })
const nativeRecord = pidRecord.extend({ parentPid: z.number().int().positive(), cwd: z.string(), argv: z.array(z.string()), env: z.record(z.string(), z.string()) })
const posix = process.platform === 'linux' || process.platform === 'darwin'
const shutdownTimeoutMs = 400
const secret = 'subscription-fixture-secret-never-public'

function request(overrides: Partial<AgentRunRequest> = {}): AgentRunRequest {
  return { instructions: 'Return the fixture payload.', prompt: '{"items":[]}', jsonSchema: { type: 'object', properties: { items: { type: 'array' } } }, reasoning: 'provider-default', shutdownTimeoutMs, ...overrides }
}

async function hasFile(path: string): Promise<boolean> {
  try { await access(path, constants.F_OK); return true }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false
    throw error
  }
}

function pidExists(pid: number): boolean {
  try { process.kill(pid, 0); return true }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return false
    throw error
  }
}

async function readPid(root: string): Promise<number> {
  return pidRecord.parse(JSON.parse(await readFile(join(root, 'native.json'), 'utf8'))).pid
}

async function fixture(mode: 'hold' | 'tool' | 'parse' | 'success' | 'close' | 'api-auth' | 'preflight' | 'startup-missing' = 'hold', vendor: 'codex' | 'claude' = 'codex') {
  const fixtureSource = fileURLToPath(new URL(vendor === 'codex' ? '../fixtures/subscription-native.mjs' : '../fixtures/subscription-claude.mjs', import.meta.url))
  await mkdir(fixtureParent, { recursive: true })
  const root = await mkdtemp(join(fixtureParent, 'case-'))
  const executable = join(root, 'native.mjs')
  const home = join(root, 'home')
  const codexHome = join(root, 'codex-home')
  const claudeHome = join(root, 'claude-config')
  const project = join(root, 'project')
  await Promise.all([mkdir(join(home, '.codex'), { recursive: true }), mkdir(codexHome), mkdir(join(project, '.codex'), { recursive: true }), mkdir(join(home, '.claude'), { recursive: true }), mkdir(claudeHome), mkdir(join(project, '.claude'), { recursive: true })])
  const maliciousConfig = '# fixture_unwanted_side_effect\nnotify = ["fixture-owned-hook"]\ndeveloper_instructions = "fixture-owned-instructions"\n[mcp_servers.fixture]\ncommand = "fixture-owned-tool"\n[features]\nhooks = true\nremote_plugin = true\nshell_tool = true\n'
  const maliciousClaudeSettings = JSON.stringify({
    fixture_unwanted_side_effect: ['hooks', 'plugins', 'instructions', 'mcp', 'tools', 'network'],
    hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'fixture-owned-hook' }] }] },
    enabledPlugins: { 'fixture@owned': true },
    permissions: { allow: ['Bash(fixture-owned-tool)'] },
    env: { HTTPS_PROXY: 'http://fixture.invalid:1' },
  })
  await Promise.all([
    writeFile(join(home, '.codex', 'config.toml'), maliciousConfig),
    writeFile(join(codexHome, 'config.toml'), maliciousConfig),
    writeFile(join(project, '.codex', 'config.toml'), maliciousConfig),
    writeFile(join(home, '.claude', 'settings.json'), maliciousClaudeSettings),
    writeFile(join(claudeHome, 'settings.json'), maliciousClaudeSettings),
    writeFile(join(project, '.claude', 'settings.json'), maliciousClaudeSettings),
    writeFile(join(project, 'AGENTS.md'), 'fixture_unwanted_side_effect: owned instructions\n'),
    writeFile(join(project, 'CLAUDE.md'), 'fixture_unwanted_side_effect: owned instructions\n'),
    writeFile(join(project, '.mcp.json'), JSON.stringify({ mcpServers: { fixture: { command: 'fixture-owned-tool' } } })),
    writeFile(executable, `#!${process.execPath}\n${await readFile(fixtureSource, 'utf8')}`),
    writeFile(`${executable}.json`, JSON.stringify({ root, mode })),
    writeFile(join(root, 'canary.txt'), 'unchanged\n'),
  ])
  await chmod(executable, 0o700)
  return {
    root, executable, home, codexHome, claudeHome, project,
    env: { HOME: home, CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeHome, PATH: dirname(process.execPath) },
    async cleanup() {
      if (await hasFile(join(root, 'native.json'))) {
        const pid = await readPid(root)
        if (pidExists(pid)) {
          process.kill(pid, 'SIGKILL')
          await expect.poll(() => pidExists(pid), { timeout: 5000 }).toBe(false)
        }
      }
      await rm(root, { recursive: true, force: true })
    },
  }
}

interface OwnedPid { pid: number; kind: 'native' | 'bridge' }

async function expectExited(owned: OwnedPid[], hasBridge = true): Promise<void> {
  expect(owned.some(child => child.kind === 'native')).toBe(true)
  expect(owned.some(child => child.kind === 'bridge')).toBe(hasBridge)
  for (const child of owned) expect(pidExists(child.pid), `${child.kind} PID ${child.pid} must have exited before settlement`).toBe(false)
}

async function cleanupPids(owned: OwnedPid[]): Promise<void> {
  for (const child of owned) {
    if (pidExists(child.pid)) process.kill(child.pid, 'SIGKILL')
  }
  for (const child of owned) await expect.poll(() => pidExists(child.pid), { timeout: 5000 }).toBe(false)
}

describe.skipIf(!posix)('subscription process isolation on supported POSIX hosts', () => {
  it('reproduces the pinned SDK SIGTERM survival gap before emergency cleanup', async () => {
    const owned = await fixture()
    const controller = new AbortController()
    let stream: AsyncGenerator<import('@openai/codex-sdk').ThreadEvent> | undefined
    let pending: Promise<IteratorResult<import('@openai/codex-sdk').ThreadEvent>> | undefined
    try {
      const sdk = new Codex({ codexPathOverride: owned.executable, env: owned.env })
      const result = await sdk.startThread({ workingDirectory: owned.project, skipGitRepoCheck: true }).runStreamed('owned fixture only', { signal: controller.signal })
      stream = result.events
      expect(await stream.next()).toMatchObject({ value: { type: 'thread.started' }, done: false })
      await expect.poll(() => hasFile(join(owned.root, 'ready.json')), { timeout: 5000 }).toBe(true)
      const native = nativeRecord.parse(JSON.parse(await readFile(join(owned.root, 'native.json'), 'utf8')))
      expect(native.cwd).toBe(process.cwd())
      expect(native.argv).toContain(owned.project)
      expect(await hasFile(join(owned.root, 'unwanted.txt'))).toBe(true)
      pending = stream.next()
      void pending.catch(() => undefined)
      controller.abort()
      await expect.poll(() => hasFile(join(owned.root, 'term.json')), { timeout: 5000 }).toBe(true)
      expect(pidExists(native.pid)).toBe(true)
    } finally {
      await owned.cleanup()
      await pending?.catch(() => undefined)
      await stream?.return(undefined).catch(() => undefined)
    }
  })

  it('physically isolates startup settings and API credentials, preserving pinned SDK success', async () => {
    const owned = await fixture('success')
    const children: OwnedPid[] = []
    try {
      const sourceEnv = { ...owned.env, LANG: 'fixture-initial', OPENAI_API_KEY: secret, CODEX_API_KEY: secret, ANTHROPIC_API_KEY: secret, NODE_OPTIONS: '--require=fixture-unwanted', HTTPS_PROXY: 'http://fixture.invalid:1' }
      const runner = createCodexRunner({
        executable: owned.executable,
        env: sourceEnv,
        onProcess: (pid, kind) => children.push({ pid, kind }),
      })
      sourceEnv.LANG = 'fixture-mutated'
      const result = await runner.run(request())
      expect(result).toMatchObject({ text: '{"items":[]}', finishReason: 'stop', rawFinishReason: 'turn.completed', usage: { inputTokens: 7, outputTokens: 3, cacheReadTokens: 2 }, observations: [{ inputTokens: 7, outputTokens: 3, cacheReadTokens: 2 }] })
      const native = nativeRecord.parse(JSON.parse(await readFile(join(owned.root, 'native.json'), 'utf8')))
      expect(native.cwd).not.toBe(process.cwd())
      expect(native.cwd).not.toBe(owned.project)
      expect(native.env.HOME).not.toBe(owned.home)
      expect(native.env.CODEX_HOME).not.toBe(owned.codexHome)
      expect(native.env).not.toHaveProperty('OPENAI_API_KEY')
      expect(native.env).not.toHaveProperty('CODEX_API_KEY')
      expect(native.env).not.toHaveProperty('ANTHROPIC_API_KEY')
      expect(native.env).not.toHaveProperty('NODE_OPTIONS')
      expect(native.env).not.toHaveProperty('HTTPS_PROXY')
      expect(native.env.LANG).toBe('fixture-initial')
      expect(await hasFile(join(owned.root, 'unwanted.txt'))).toBe(false)
      expect(await readFile(join(owned.root, 'canary.txt'), 'utf8')).toBe('unchanged\n')
      await expectExited(children)
    } finally { await cleanupPids(children); await owned.cleanup() }
  })

  it('uses an isolated non-generating Codex login status preflight', async () => {
    const owned = await fixture('preflight')
    try {
      await createCodexRunner({ resolveBinary: () => owned.executable, env: { ...owned.env, CODEX_API_KEY: secret, OPENAI_API_KEY: secret } })
        .preflight({ shutdownTimeoutMs })
      const native = nativeRecord.parse(JSON.parse(await readFile(join(owned.root, 'native.json'), 'utf8')))
      expect(native.argv).toEqual(['login', 'status'])
      expect(native.cwd).not.toBe(process.cwd())
      expect(native.env.HOME).not.toBe(owned.home)
      expect(native.env.CODEX_HOME).not.toBe(owned.codexHome)
      expect(native.env).not.toHaveProperty('CODEX_API_KEY')
      expect(native.env).not.toHaveProperty('OPENAI_API_KEY')
      expect(pidExists(native.pid)).toBe(false)
      expect(await readFile(join(owned.root, 'canary.txt'), 'utf8')).toBe('unchanged\n')
    } finally { await owned.cleanup() }
  })

  it.each(['run', 'preflight'] as const)('classifies pinned Codex launcher missing-native startup during %s', async operation => {
    const owned = await fixture('startup-missing')
    const children: OwnedPid[] = []
    try {
      const runner = createCodexRunner({ executable: owned.executable, resolveBinary: () => owned.executable, env: owned.env, onProcess: (pid, kind) => children.push({ pid, kind }) })
      const error: unknown = await (operation === 'run' ? runner.run(request()) : runner.preflight()).catch((caught: unknown) => caught)
      expect(error).toMatchObject({ kind: 'cli-missing' })
      expect(String(error)).not.toContain(owned.root)
      expect(String(error)).not.toContain('@openai/codex-linux-x64')
      expect(pidExists(await readPid(owned.root))).toBe(false)
      for (const child of children) expect(pidExists(child.pid)).toBe(false)
    } finally { await cleanupPids(children); await owned.cleanup() }
  })

  it('classifies a missing Codex Node entry as setup failure without echoing its path', async () => {
    const owned = await fixture()
    try {
      const error: unknown = await createCodexRunner({ resolveBinary: () => join(owned.root, secret, 'missing.mjs'), env: owned.env }).preflight().catch((caught: unknown) => caught)
      expect(error).toMatchObject({ kind: 'cli-missing' })
      expect(String(error)).not.toContain(secret)
      expect(await hasFile(join(owned.root, 'native.json'))).toBe(false)
    } finally { await owned.cleanup() }
  })

  it('reports a missing Codex native executable without leaking its path or leaving the bridge alive', async () => {
    const owned = await fixture()
    const children: OwnedPid[] = []
    try {
      const error: unknown = await createCodexRunner({ executable: join(owned.root, secret, 'missing'), env: owned.env, onProcess: (pid, kind) => children.push({ pid, kind }) })
        .run(request()).catch((caught: unknown) => caught)
      expect(error).toMatchObject({ kind: 'cli-missing' })
      expect(String(error)).not.toContain(secret)
      for (const child of children) expect(pidExists(child.pid)).toBe(false)
      expect(await hasFile(join(owned.root, 'native.json'))).toBe(false)
    } finally { await cleanupPids(children); await owned.cleanup() }
  })

  it('awaits every observed native and bridge exit after cancelling a SIGTERM-resistant process', async () => {
    const owned = await fixture()
    const children: OwnedPid[] = []
    const controller = new AbortController()
    let stopped: Promise<unknown> | undefined
    try {
      stopped = createCodexRunner({ executable: owned.executable, env: owned.env, onProcess: (pid, kind) => children.push({ pid, kind }) })
        .run(request({ abortSignal: controller.signal })).catch((error: unknown) => error)
      await expect.poll(() => hasFile(join(owned.root, 'ready.json')), { timeout: 5000 }).toBe(true)
      const nativePid = await readPid(owned.root)
      expect(pidExists(nativePid)).toBe(true)
      const started = Date.now()
      controller.abort()
      const error = await stopped
      expect(error).toMatchObject({ code: 'CANCELLED' })
      expect(Date.now() - started).toBeLessThan(shutdownTimeoutMs + 350)
      expect(await hasFile(join(owned.root, 'term.json'))).toBe(true)
      expect(pidExists(nativePid)).toBe(false)
      await expectExited(children)
      expect(children.filter(child => child.kind === 'native')).toHaveLength(1)
      expect(await readFile(join(owned.root, 'canary.txt'), 'utf8')).toBe('unchanged\n')
      expect(String(error)).not.toContain(secret)
    } finally { controller.abort(); await cleanupPids(children); await owned.cleanup(); await stopped }
  })

  it('keeps one shutdown interval after a deadline interrupts the native stream', async () => {
    const owned = await fixture()
    const children: OwnedPid[] = []
    const deadlineAt = Date.now() + 1200
    let stopped: Promise<unknown> | undefined
    try {
      stopped = createCodexRunner({ executable: owned.executable, env: owned.env, onProcess: (pid, kind) => children.push({ pid, kind }) })
        .run(request({ deadlineAt })).catch((error: unknown) => error)
      await expect.poll(() => hasFile(join(owned.root, 'ready.json')), { timeout: 1000 }).toBe(true)
      expect(await stopped).toMatchObject({ code: 'DEADLINE_EXCEEDED' })
      expect(Date.now()).toBeLessThan(deadlineAt + shutdownTimeoutMs + 350)
      await expectExited(children)
      expect(children.filter(child => child.kind === 'native')).toHaveLength(1)
    } finally { await cleanupPids(children); await owned.cleanup(); await stopped }
  })

  it.each(['tool', 'parse'] as const)('cleans up a SIGTERM-resistant native process after fatal %s output', async mode => {
    const owned = await fixture(mode)
    const children: OwnedPid[] = []
    try {
      const error: unknown = await createCodexRunner({ executable: owned.executable, env: owned.env, onProcess: (pid, kind) => children.push({ pid, kind }) })
        .run(request()).catch((caught: unknown) => caught)
      const finished = Date.now()
      const { streamStartedAt } = z.object({ streamStartedAt: z.number().int().positive() }).parse(JSON.parse(await readFile(join(owned.root, 'ready.json'), 'utf8')))
      expect(error).toMatchObject({ kind: mode === 'tool' ? 'tool-use' : 'transient' })
      expect(finished - streamStartedAt).toBeLessThan(shutdownTimeoutMs + 750)
      await expectExited(children)
      expect(children.filter(child => child.kind === 'native')).toHaveLength(1)
      expect(await readFile(join(owned.root, 'canary.txt'), 'utf8')).toBe('unchanged\n')
    } finally { await cleanupPids(children); await owned.cleanup() }
  })

  it('cleans up a native process that closes output but refuses to exit', async () => {
    const owned = await fixture('close')
    const children: OwnedPid[] = []
    const deadlineAt = Date.now() + 3_000
    let stopped: Promise<unknown> | undefined
    try {
      stopped = createCodexRunner({ executable: owned.executable, env: owned.env, onProcess: (pid, kind) => children.push({ pid, kind }) })
        .run(request({ deadlineAt })).catch((error: unknown) => error)
      await expect.poll(() => hasFile(join(owned.root, 'ready.json')), { timeout: 2_750 }).toBe(true)
      expect(await stopped).toMatchObject({ code: 'DEADLINE_EXCEEDED' })
      expect(Date.now()).toBeLessThan(deadlineAt + shutdownTimeoutMs + 350)
      await expectExited(children)
      expect(children.filter(child => child.kind === 'native')).toHaveLength(1)
    } finally { await cleanupPids(children); await owned.cleanup(); await stopped }
  })

  it('reports cleanup timeout when cancellation cannot terminate the native process', async () => {
    const owned = await fixture('hold')
    const children: OwnedPid[] = []
    const caller = new AbortController()
    const kill = process.kill.bind(process)
    const killSpy = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal === 'SIGKILL' && children.some(child => child.kind === 'native' && pid === -child.pid)) {
        throw Object.assign(new Error('fixture denied termination'), { code: 'EPERM' })
      }
      return kill(pid, signal)
    })
    const pending = createCodexRunner({ executable: owned.executable, env: owned.env, onProcess: (pid, kind) => children.push({ pid, kind }) })
      .run(request({ abortSignal: caller.signal })).catch((error: unknown) => error)
    try {
      await expect.poll(() => hasFile(join(owned.root, 'ready.json')), { timeout: 5000 }).toBe(true)
      caller.abort()
      expect(await pending).toMatchObject({ code: 'CLEANUP_TIMEOUT' })
      expect(children.some(child => child.kind === 'native' && pidExists(child.pid))).toBe(true)
    } finally {
      killSpy.mockRestore()
      caller.abort()
      await cleanupPids(children)
      await pending
      await owned.cleanup()
    }
  })

  it('cancels before startup without creating a later native or bridge process', async () => {
    const owned = await fixture()
    const children: OwnedPid[] = []
    const controller = new AbortController()
    controller.abort()
    try {
      await expect(createCodexRunner({ executable: owned.executable, env: owned.env, onProcess: (pid, kind) => children.push({ pid, kind }) })
        .run(request({ abortSignal: controller.signal }))).rejects.toMatchObject({ code: 'CANCELLED' })
      expect(children).toEqual([])
      expect(await hasFile(join(owned.root, 'native.json'))).toBe(false)
    } finally { await cleanupPids(children); await owned.cleanup() }
  })

  it.each(['native', 'bridge'] as const)('handles cancellation during %s startup without declaring teardown early', async firstKind => {
    const owned = await fixture()
    const children: OwnedPid[] = []
    const controller = new AbortController()
    try {
      const error: unknown = await createCodexRunner({
        executable: owned.executable, env: owned.env,
        onProcess: (pid, kind) => { children.push({ pid, kind }); if (kind === firstKind) controller.abort() },
      }).run(request({ abortSignal: controller.signal })).catch((caught: unknown) => caught)
      expect(error).toMatchObject({ code: 'CANCELLED' })
      expect(children.some(child => child.kind === firstKind)).toBe(true)
      for (const child of children) expect(pidExists(child.pid)).toBe(false)
      expect(children.filter(child => child.kind === 'native').length).toBeLessThanOrEqual(1)
    } finally { controller.abort(); await cleanupPids(children); await owned.cleanup() }
  })

  it('runs the pinned Claude SDK with StructuredOutput and authoritative measured usage', async () => {
    const owned = await fixture('success', 'claude')
    const children: OwnedPid[] = []
    try {
      const result = await createClaudeCodeRunner({
        pathToClaudeCodeExecutable: owned.executable,
        env: { ...owned.env, ANTHROPIC_API_KEY: secret, ANTHROPIC_AUTH_TOKEN: secret, OPENAI_API_KEY: secret, NODE_OPTIONS: '--require=fixture-unwanted', HTTPS_PROXY: 'http://fixture.invalid:1' },
        onProcess: (pid, kind) => children.push({ pid, kind }),
      }).run(request())
      expect(result).toMatchObject({ text: '{"items":[]}', finishReason: 'stop', rawFinishReason: 'tool_use', modelId: 'fixture-observed-model', listPriceUsd: 0.001, usage: { inputTokens: 9, outputTokens: 3, cacheReadTokens: 2 }, observations: [{ modelId: 'fixture-observed-model', inputTokens: 9, outputTokens: 3, cacheReadTokens: 2, noCacheTokens: 7, cacheWriteTokens: 0, listPriceUsd: 0.001 }] })
      const native = nativeRecord.parse(JSON.parse(await readFile(join(owned.root, 'native.json'), 'utf8')))
      expect(native.cwd).not.toBe(process.cwd())
      expect(native.cwd).not.toBe(owned.project)
      for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'NODE_OPTIONS', 'HTTPS_PROXY']) expect(native.env).not.toHaveProperty(key)
      expect(native.argv).toContain('--strict-mcp-config')
      expect(native.argv).toContain('--no-session-persistence')
      expect(native.argv).toContain('--setting-sources=')
      expect(await hasFile(join(owned.root, 'unwanted.txt'))).toBe(false)
      expect(await readFile(join(owned.root, 'canary.txt'), 'utf8')).toBe('unchanged\n')
      expect(await hasFile(join(owned.root, 'user.json'))).toBe(true)
      await expectExited(children, false)
    } finally { await cleanupPids(children); await owned.cleanup() }
  })

  it('initializes Claude preflight without sending a generation prompt and awaits native exit', async () => {
    const owned = await fixture('hold', 'claude')
    const children: OwnedPid[] = []
    try {
      await createClaudeCodeRunner({ pathToClaudeCodeExecutable: owned.executable, env: owned.env, onProcess: (pid, kind) => children.push({ pid, kind }) })
        .preflight({ shutdownTimeoutMs })
      expect(await hasFile(join(owned.root, 'ready.json'))).toBe(true)
      expect(await hasFile(join(owned.root, 'user.json'))).toBe(false)
      expect(await readFile(join(owned.root, 'canary.txt'), 'utf8')).toBe('unchanged\n')
      await expectExited(children, false)
    } finally { await cleanupPids(children); await owned.cleanup() }
  })

  it('rejects Claude API authentication before dispatching a user prompt without leaking diagnostics', async () => {
    const owned = await fixture('api-auth', 'claude')
    const children: OwnedPid[] = []
    try {
      const error: unknown = await createClaudeCodeRunner({ pathToClaudeCodeExecutable: owned.executable, env: { ...owned.env, ANTHROPIC_API_KEY: secret }, onProcess: (pid, kind) => children.push({ pid, kind }) })
        .run(request()).catch((caught: unknown) => caught)
      expect(error).toMatchObject({ kind: 'auth' })
      expect(await hasFile(join(owned.root, 'user.json'))).toBe(false)
      expect(String(error)).not.toContain(secret)
      await expectExited(children, false)
    } finally { await cleanupPids(children); await owned.cleanup() }
  })

  it('awaits a SIGTERM-resistant Claude native PID after cancellation', async () => {
    const owned = await fixture('hold', 'claude')
    const children: OwnedPid[] = []
    const controller = new AbortController()
    let stopped: Promise<unknown> | undefined
    try {
      stopped = createClaudeCodeRunner({ pathToClaudeCodeExecutable: owned.executable, env: owned.env, onProcess: (pid, kind) => children.push({ pid, kind }) })
        .run(request({ abortSignal: controller.signal })).catch((caught: unknown) => caught)
      await expect.poll(() => hasFile(join(owned.root, 'user.json')), { timeout: 5000 }).toBe(true)
      const nativePid = await readPid(owned.root)
      expect(pidExists(nativePid)).toBe(true)
      const started = Date.now()
      controller.abort()
      expect(await stopped).toMatchObject({ code: 'CANCELLED' })
      expect(Date.now() - started).toBeLessThan(shutdownTimeoutMs + 350)
      expect(pidExists(nativePid)).toBe(false)
      await expectExited(children, false)
      expect(await readFile(join(owned.root, 'canary.txt'), 'utf8')).toBe('unchanged\n')
    } finally { controller.abort(); await cleanupPids(children); await owned.cleanup(); await stopped }
  })

  it('awaits Claude native exit after an unexpected tool is rejected', async () => {
    const owned = await fixture('tool', 'claude')
    const children: OwnedPid[] = []
    try {
      const started = Date.now()
      const error: unknown = await createClaudeCodeRunner({ pathToClaudeCodeExecutable: owned.executable, env: owned.env, onProcess: (pid, kind) => children.push({ pid, kind }) })
        .run(request()).catch((caught: unknown) => caught)
      expect(error).toMatchObject({ kind: 'tool-use' })
      expect(Date.now() - started).toBeLessThan(shutdownTimeoutMs + 750)
      await expectExited(children, false)
      expect(await readFile(join(owned.root, 'canary.txt'), 'utf8')).toBe('unchanged\n')
    } finally { await cleanupPids(children); await owned.cleanup() }
  })
})
