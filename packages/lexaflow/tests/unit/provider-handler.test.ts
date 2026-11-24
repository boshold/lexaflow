import { describe, expect, it, vi } from 'vitest'
import { Writable } from 'node:stream'
import { ConfigError } from '@bosdev/lexaflow-library'
import type { AiProviderStatus, ProviderDetection } from '@bosdev/lexaflow-library'
import { createGroupedCommandHandlers, renderProviderTable } from '../../src/cli/grouped-commands.js'
import { createJsonReporter } from '../../src/cli/json-reporter.js'

const DETECTIONS: ProviderDetection[] = [
  { provider: 'google', kind: 'api', label: 'Gemini API', state: 'missing-key', hint: 'set GOOGLE_AI_TOKEN' },
  { provider: 'claude-code', kind: 'subscription', label: 'Claude subscription', state: 'ready' },
]

const CONTEXT: AiProviderStatus = {
  configDir: '/project',
  selection: { provider: 'claude-code', source: 'local', modelSource: 'default' },
  detections: DETECTIONS,
}

function harness(options: { tty?: boolean; useProcessTty?: boolean; json?: boolean; status?: AiProviderStatus | Error; picked?: 'google' } = {}) {
  let stdout = ''
  let stderr = ''
  const reporter = createJsonReporter({ json: options.json ?? false, isTTY: false, env: {},
    stdout: new Writable({ write(chunk: Buffer, _encoding, done) { stdout += chunk.toString(); done() } }),
    stderr: new Writable({ write(chunk: Buffer, _encoding, done) { stderr += chunk.toString(); done() } }),
  })
  const status = options.status ?? CONTEXT
  const providerStatus = vi.fn(async () => { if (status instanceof Error) throw status; return status })
  const pickProvider = vi.fn(async () => options.picked)
  const handlers = createGroupedCommandHandlers({
    engineFactory: vi.fn(), importCatalog: vi.fn(), reporter, cwd: '/project', env: {},
    providerStatus, pickProvider, ...(options.useProcessTty ? {} : { interactive: () => options.tty === true }), fileExists: () => true,
  })
  return { run: (input: Record<string, unknown>) => handlers.provider(input), providerStatus, pickProvider, stdout: () => stdout, stderr: () => stderr }
}

describe('provider command', () => {
  it('shows the picker with the current choice and the config dir', async () => {
    const test = harness({ tty: true, picked: 'google' })
    expect(await test.run({ config: 'custom.json' })).toBe(0)
    expect(test.providerStatus).toHaveBeenCalledWith({ configFile: 'custom.json', cwd: '/project' })
    expect(test.pickProvider).toHaveBeenCalledWith(DETECTIONS, { cwd: '/project', current: 'claude-code' })
  })

  it('omits current when nothing is selected', async () => {
    const test = harness({ tty: true, picked: 'google', status: { ...CONTEXT, selection: null } })
    await test.run({})
    expect(test.pickProvider).toHaveBeenCalledWith(DETECTIONS, { cwd: '/project' })
  })

  it('exits 130 when the picker is cancelled', async () => {
    expect(await harness({ tty: true }).run({})).toBe(130)
  })

  it('warns when LEXAFLOW_AI_PROVIDER still overrides the choice', async () => {
    const test = harness({ tty: true, picked: 'google', status: { ...CONTEXT, selection: { provider: 'codex', source: 'env', modelSource: 'default' } } })
    expect(await test.run({})).toBe(0)
    expect(test.stderr()).toContain('LEXAFLOW_AI_PROVIDER=codex')
  })

  it('exits 2 with AI_PICKER_NOT_TTY without --list in a non-TTY, before detecting', async () => {
    const test = harness()
    expect(await test.run({})).toBe(2)
    expect(test.stderr()).toMatch(/^AI_PICKER_NOT_TTY: /)
    expect(test.providerStatus).not.toHaveBeenCalled()
    expect(test.pickProvider).not.toHaveBeenCalled()
  })

  it.each([
    [true, true, 0], [true, false, 2], [false, true, 2], [false, false, 2],
  ] as const)('checks the real streams before opening the picker (input=%s, output=%s)', async (input, output, exit) => {
    const originalInput = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY')
    const originalOutput = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY')
    try {
      Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: input })
      Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: output })
      const test = harness({ useProcessTty: true, picked: 'google' })
      expect(await test.run({})).toBe(exit)
      expect(test.pickProvider).toHaveBeenCalledTimes(exit === 0 ? 1 : 0)
    } finally {
      if (originalInput) Object.defineProperty(process.stdin, 'isTTY', originalInput)
      else Reflect.deleteProperty(process.stdin, 'isTTY')
      if (originalOutput) Object.defineProperty(process.stdout, 'isTTY', originalOutput)
      else Reflect.deleteProperty(process.stdout, 'isTTY')
    }
  })

  it('does not warn when the environment already selects the chosen provider', async () => {
    const test = harness({ tty: true, picked: 'google', status: { ...CONTEXT, selection: { provider: 'google', source: 'env', modelSource: 'default' } } })
    expect(await test.run({})).toBe(0)
    expect(test.stderr()).toBe('')
  })

  it('prints the table to stdout with --list', async () => {
    const test = harness()
    expect(await test.run({ list: true })).toBe(0)
    expect(test.stdout()).toBe(`${renderProviderTable(DETECTIONS, CONTEXT.selection).join('\n')}\n`)
    expect(test.stderr()).toBe('')
    expect(test.pickProvider).not.toHaveBeenCalled()
  })

  it('prints detections and selection as JSON with --json', async () => {
    const test = harness({ json: true })
    expect(await test.run({ json: true })).toBe(0)
    expect(JSON.parse(test.stdout())).toEqual({ detections: DETECTIONS, selection: CONTEXT.selection })
    const none = harness({ json: true, status: { ...CONTEXT, selection: null } })
    await none.run({ list: true, json: true })
    expect(JSON.parse(none.stdout())).toMatchObject({ selection: null })
  })

  it('prints detections, then the selection error, and exits 2 with --list', async () => {
    const test = harness({ status: { ...CONTEXT, selection: null, selectionError: 'AI_PROVIDER_UNKNOWN: "nope"' } })
    expect(await test.run({ list: true })).toBe(2)
    expect(test.stdout()).toBe(`${renderProviderTable(DETECTIONS, null).join('\n')}\n`)
    expect(test.stderr()).toBe('AI_PROVIDER_UNKNOWN: "nope"\n')
  })

  it('adds the selection error to JSON and exits 2', async () => {
    const test = harness({ json: true, status: { ...CONTEXT, selection: null, selectionError: 'AI_PROVIDER_UNKNOWN: "nope"' } })
    expect(await test.run({ list: true, json: true })).toBe(2)
    expect(JSON.parse(test.stdout())).toEqual({ detections: DETECTIONS, selection: null, error: 'AI_PROVIDER_UNKNOWN: "nope"' })
  })

  it('warns about a selection error and still shows the picker', async () => {
    const test = harness({ tty: true, picked: 'google', status: { ...CONTEXT, selection: null, selectionError: 'AI_PROVIDER_UNKNOWN: "nope"' } })
    expect(await test.run({})).toBe(0)
    expect(test.stderr()).toBe('AI_PROVIDER_UNKNOWN: "nope"\n')
    expect(test.pickProvider).toHaveBeenCalledWith(DETECTIONS, { cwd: '/project' })
  })

  it('reports config errors with exit 2, also as one JSON document', async () => {
    const text = harness({ status: new ConfigError('AI_PROVIDER_UNKNOWN: bad') })
    expect(await text.run({ list: true })).toBe(2)
    expect(text.stderr()).toBe('AI_PROVIDER_UNKNOWN: bad\n')
    const json = harness({ json: true, status: new ConfigError('AI_PROVIDER_UNKNOWN: bad') })
    expect(await json.run({ json: true })).toBe(2)
    expect(JSON.parse(json.stdout())).toEqual({ error: { code: 'AI_PROVIDER_UNKNOWN', message: 'AI_PROVIDER_UNKNOWN: bad' } })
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
