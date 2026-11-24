import { describe, expect, it, vi } from 'vitest'
import { Writable } from 'node:stream'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveConfig } from '@bosdev/lexaflow-library'
import { createGroupedCommandHandlers } from '../../src/cli/grouped-commands.js'
import { createJsonReporter } from '../../src/cli/json-reporter.js'
import { createRuntimeHandlers } from '../../src/cli/grouped-runtime.js'
import { createFakeGroupEngine } from '../helpers/group-engine.js'

function harness(setup: { pattern: string; attributesAdded: boolean } | undefined, options: { json?: boolean; exists?: boolean } = {}) {
  let stdout = ''
  let stderr = ''
  const reporter = createJsonReporter({ json: options.json ?? false, isTTY: false, env: {},
    stdout: new Writable({ write(chunk: Buffer, _encoding, done) { stdout += chunk.toString(); done() } }),
    stderr: new Writable({ write(chunk: Buffer, _encoding, done) { stderr += chunk.toString(); done() } }),
  })
  const config = resolveConfig({ targetLocales: [], sourceFiles: [], outputFormat: 'vue-i18n', lockFile: 'i18n/lock.json' })
  const engineFactory = vi.fn(async () => ({ engine: createFakeGroupEngine(), sourceLocale: 'en', config }))
  const setupGit = vi.fn(() => setup)
  const handlers = createGroupedCommandHandlers({ engineFactory, importCatalog: vi.fn(), reporter, cwd: '/repo', env: {}, setupGit, fileExists: () => options.exists ?? true })
  return { run: (input: Record<string, unknown>) => handlers.setupGit(input), setupGit, engineFactory, stdout: () => stdout, stderr: () => stderr }
}

describe('lock setup-git', () => {
  it('registers the driver for the configured lock file and prints the result to stdout', async () => {
    const test = harness({ pattern: 'i18n/lock.json', attributesAdded: true })
    expect(await test.run({ command: 'npx lexaflow' })).toBe(0)
    expect(test.setupGit).toHaveBeenCalledWith('/repo', 'i18n/lock.json', 'npx lexaflow')
    expect(test.stdout()).toBe('Added "i18n/lock.json merge=lexaflow" in .gitattributes; registered the lexaflow merge driver in the local git config\n')
  })

  it('keeps an existing registration and does not request an AI provider', async () => {
    const test = harness({ pattern: 'i18n/lock.json', attributesAdded: false })
    expect(await test.run({})).toBe(0)
    expect(test.engineFactory).toHaveBeenCalledWith(expect.objectContaining({ requireAiProvider: false }))
    expect(test.stdout()).toBe('Kept "i18n/lock.json merge=lexaflow" in .gitattributes; registered the lexaflow merge driver in the local git config\n')
  })

  it('exits 2 outside a git repository', async () => {
    const test = harness(undefined, { json: true })
    expect(await test.run({ json: true })).toBe(2)
    expect(JSON.parse(test.stdout())).toEqual({ error: { code: 'NOT_A_GIT_REPOSITORY', message: 'Not inside a git repository: /repo' } })
  })

  it('refuses a missing explicit config before loading', async () => {
    const test = harness({ pattern: 'x', attributesAdded: false }, { exists: false })
    expect(await test.run({ config: 'missing.ts' })).toBe(2)
    expect(test.stderr()).toBe('CONFIG_NOT_FOUND: Config file does not exist: /repo/missing.ts\n')
    expect(test.engineFactory).not.toHaveBeenCalled()
  })
})

describe('runtime setup-git', () => {
  it('also git-ignores the local estimate calibration data', async () => {
    const repo = await mkdtemp(join(tmpdir(), 'lexaflow-setup-git-'))
    try {
      execFileSync('git', ['init', '-q'], { cwd: repo })
      await writeFile(join(repo, 'lexaflow.config.json'), JSON.stringify({ sourceLocale: 'en', targetLocales: ['de'], sourceFiles: ['en.json'], outputFormat: 'vue-i18n', outputDir: 'out' }))
      const reporter = createJsonReporter({ json: true, isTTY: false, env: {}, stdout: new Writable({ write(_chunk, _encoding, done) { done() } }), stderr: new Writable({ write(_chunk, _encoding, done) { done() } }) })
      expect(await createRuntimeHandlers({ cwd: repo, reporter }).setupGit({ json: true })).toBe(0)
      expect((await readFile(join(repo, '.gitignore'), 'utf8')).split('\n')).toContain('.lexaflow-calibration.json')
    } finally {
      await rm(repo, { recursive: true, force: true })
    }
  })
})
