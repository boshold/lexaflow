import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { repositoryRoot, runProcess } from '../consumers/helpers/process.ts'

const libraryRoot = join(repositoryRoot, 'packages/lexaflow-library')
const vitest = join(dirname(fileURLToPath(import.meta.resolve('vitest/package.json'))), 'vitest.mjs')
const reason = 'LEGACY_LIVE_DISABLED'
const sentinel = 'lexaflow-no-real-credentials-sentinel'
const ToolsSchema = z.object({ executable: z.string(), executableHash: z.string(), packageFile: z.string(), packageHash: z.string(), version: z.literal('12.18.0') }).strict()
const EventsSchema = z.array(z.enum(['socket', 'fetch', 'provider-import']))
let directory: string
let manager: string
let environment: NodeJS.ProcessEnv

const preload = `
import { appendFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { Socket } from 'node:net'
const events = process.env.LEGACY_SENTINEL_EVENTS
if (!events) throw new Error('SENTINEL_NOT_CONFIGURED')
const deny = event => {
  appendFileSync(events, JSON.stringify(event) + '\\n')
  throw new Error('SENTINEL_DISPATCH_DENIED')
}
Socket.prototype.connect = function () { return deny('socket') }
globalThis.fetch = async function () { return deny('fetch') }
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier.startsWith('@ai-sdk/') || specifier === '@anthropic-ai/claude-agent-sdk' || specifier === '@openai/codex-sdk') return deny('provider-import')
  return nextResolve(specifier, context)
} })
`

beforeAll(async () => {
  await mkdir(join(repositoryRoot, 'tests/compat/.work'), { recursive: true })
  directory = await mkdtemp(join(repositoryRoot, 'tests/compat/.work/legacy-live-'))
  const home = join(directory, 'home')
  const bin = join(directory, 'bin')
  await mkdir(home)
  await mkdir(bin)
  await symlink(process.execPath, join(bin, 'node'))
  await writeFile(join(directory, 'sentinel-guard.mjs'), preload)
  await writeFile(join(directory, 'sentinel.env'), `ANTHROPIC_API_KEY=${sentinel}\n`)
  await writeFile(join(directory, 'direct.config.ts'), `export default { root: ${JSON.stringify(libraryRoot)}, test: { include: ['tests/live/*.live.test.ts'], fileParallelism: false, maxWorkers: 1, passWithNoTests: false } }\n`)
  const tools = ToolsSchema.parse(JSON.parse(await readFile(join(repositoryRoot, 'tests/consumers/.work/TestRunner-tools.json'), 'utf8')))
  expect(createHash('sha256').update(await readFile(tools.executable)).digest('hex')).toBe(tools.executableHash)
  expect(createHash('sha256').update(await readFile(tools.packageFile)).digest('hex')).toBe(tools.packageHash)
  expect(z.object({ name: z.literal('pnpm'), version: z.literal('12.18.0') }).parse(JSON.parse(await readFile(tools.packageFile, 'utf8'))).version).toBe('12.18.0')
  manager = tools.executable
  environment = {
    PATH: [bin, process.env.PATH].filter(value => value !== undefined).join(delimiter),
    HOME: home, CODEX_HOME: join(home, '.codex'), CLAUDE_CONFIG_DIR: join(home, '.claude'),
    LANG: 'C.UTF-8', CI: 'true', NO_COLOR: '1',
    NODE_OPTIONS: `--import=${pathToFileURL(join(directory, 'sentinel-guard.mjs')).href}`,
    PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: 'false', PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS: 'false', PNPM_CONFIG_OFFLINE: 'true', COREPACK_ENABLE_NETWORK: '0',
    ANTHROPIC_API_KEY: sentinel, ANTHROPIC_KEY: sentinel, OPENAI_API_KEY: sentinel,
    GOOGLE_AI_TOKEN: sentinel, MISTRAL_AI_TOKEN: sentinel, DEEPL_API_KEY: sentinel,
    LEXAFLOW_LIVE_SUBSCRIPTION: 'claude-code,codex', LEXAFLOW_LIVE_VALIDATION: 'true',
    LEXAFLOW_VALIDATION_ENV_FILE: join(directory, 'sentinel.env'),
  }
})

afterAll(async () => {
  if (directory !== undefined) await rm(directory, { recursive: true, force: true })
})

async function runSentinel(command: string, args: string[], name: string) {
  const eventsFile = join(directory, `${name}.jsonl`)
  await writeFile(eventsFile, '')
  const result = await runProcess(command, args, { cwd: libraryRoot, env: { ...environment, LEGACY_SENTINEL_EVENTS: eventsFile }, timeoutMs: 30_000 })
  const raw = (await readFile(eventsFile, 'utf8')).trim()
  const events = EventsSchema.parse(raw === '' ? [] : raw.split('\n').map(line => JSON.parse(line)))
  return { ...result, events }
}

describe('legacy live entrypoints refuse unbudgeted execution', () => {
  it('runs the actual package script and refuses even with every sentinel credential and subscription opt-in', async () => {
    const result = await runSentinel(manager, ['run', 'test:live'], 'script')
    expect(result.code).not.toBe(0)
    expect(result.stderr + result.stdout).toContain(reason)
    expect(result.stderr + result.stdout).not.toContain(sentinel)
    expect(result.events).toEqual([])
  })

  it('refuses direct legacy live config invocation before provider imports or dispatch', async () => {
    const result = await runSentinel(process.execPath, [vitest, 'run', '--config', 'vitest.live.config.ts'], 'config')
    expect(result.code).not.toBe(0)
    expect(result.stderr + result.stdout).toContain(reason)
    expect(result.stderr + result.stdout).not.toContain(sentinel)
    expect(result.events).toEqual([])
  })

  it.each(['quality', 'subscription'])('refuses the direct %s suite even with a separate config', async name => {
    const result = await runSentinel(process.execPath, [vitest, 'run', '--config', join(directory, 'direct.config.ts'), `tests/live/${name}.live.test.ts`], name)
    expect(result.code).not.toBe(0)
    expect(result.stderr + result.stdout).toContain(reason)
    expect(result.stderr + result.stdout).not.toContain(sentinel)
    expect(result.events).toEqual([])
  })

  it('proves the sentinel blocks and records an attempted dispatch without making a network request', async () => {
    const result = await runSentinel(process.execPath, ['-e', "fetch('https://api.anthropic.com/v1/messages')"], 'guard-control')
    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain('SENTINEL_DISPATCH_DENIED')
    expect(result.events).toEqual(['fetch'])
  })
})
