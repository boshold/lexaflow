import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

const loggerLog = vi.hoisted(() => vi.fn())
const loggerError = vi.hoisted(() => vi.fn())

vi.mock('@bosdev/lexaflow-library', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@bosdev/lexaflow-library')>()
  return {
    ...actual,
    loadLexaflowConfig: vi.fn(),
    createLogger: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: loggerError, debug: vi.fn(), log: loggerLog })),
  }
})

import { hash, loadLexaflowConfig, resolveConfig, withAcceptedChecks } from '@bosdev/lexaflow-library'
import { qaHandler } from '../../src/cli/commands/qa.js'

const mockLoadConfig = vi.mocked(loadLexaflowConfig)
const dirs: string[] = []
const startDir = process.cwd()

function git(dir: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, stdio: 'ignore' })
}

function write(dir: string, path: string, value: unknown): void {
  mkdirSync(join(dir, path, '..'), { recursive: true })
  writeFileSync(join(dir, path), `${JSON.stringify(value, null, 2)}\n`)
}

function project(options: { git?: boolean } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'lexaflow-qa-since-'))
  dirs.push(dir)
  write(dir, 'i18n/source/app.json', { open: 'Kran öffnen', lift: 'Gabel heben', count: '{{count}} Kräne' })
  write(dir, 'i18n/output/en.json', { open: 'Open hoist', lift: 'Lift fork', count: 'Cranes' })
  if (options.git !== false) {
    git(dir, 'init', '-q', '-b', 'main')
    git(dir, 'add', '.')
    git(dir, 'commit', '-q', '-m', 'initial')
  }
  mockLoadConfig.mockResolvedValue(resolveConfig({
    sourceLocale: 'de',
    targetLocales: ['en', 'fr'],
    sourceFiles: ['i18n/source/app.json'],
    outputFormat: 'i18next',
    outputDir: 'i18n/output',
    lockFile: 'i18n/lock.json',
    output: { namespaceMode: 'merge' },
    adapter: 'ai',
    ai: { provider: 'google', apiKey: 'not-a-real-key', glossary: { en: { Kran: 'crane', Gabel: 'fork' }, fr: { Gabel: 'fourche' } } },
  }))
  process.chdir(dir)
  return dir
}

function logged(): string[] {
  return loggerLog.mock.calls.map(([line]) => String(line))
}

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  process.chdir(startDir)
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('qa --since', () => {
  it('exits 2 when an output file is outside the git repository', async () => {
    const dir = project()
    const outside = mkdtempSync(join(tmpdir(), 'lexaflow-qa-since-outside-'))
    dirs.push(outside)
    write(outside, 'en.json', { open: 'Open hoist' })
    const config = await mockLoadConfig()
    mockLoadConfig.mockResolvedValue({ ...config, outputDir: outside })
    process.chdir(dir)
    expect(await qaHandler({ since: 'HEAD' })).toBe(2)
    expect(loggerError).toHaveBeenCalledWith(expect.stringMatching(/^qa --since: .*en\.json is outside the git repository /))
  })

  it('reports only findings on values changed since the ref; exits 0 without changed values', async () => {
    const dir = project()
    expect(await qaHandler({})).toBe(1)
    loggerLog.mockClear()

    expect(await qaHandler({ since: 'HEAD' })).toBe(0)
    expect(logged()).toContain('Since HEAD: 0 finding(s) on new or changed values, 2 older finding(s) not shown')

    write(dir, 'i18n/output/en.json', { open: 'Open hoist', lift: 'Lift prong', count: 'Cranes' })
    loggerLog.mockClear()
    expect(await qaHandler({ since: 'HEAD' })).toBe(1)
    const lines = logged()
    expect(lines).toContain('  [en] app::lift: "Gabel" should be "fork"')
    expect(lines.some(line => line.includes('app::open'))).toBe(false)
    expect(lines.some(line => line.includes('app::count'))).toBe(false)
    expect(lines).toContain('Since HEAD: 1 finding(s) on new or changed values, 2 older finding(s) not shown')
  })

  it('exits 0 when the only findings on changed values are accepted by review', async () => {
    const dir = project()
    write(dir, 'i18n/source/app.json', { save: 'Datei speichern' })
    write(dir, 'i18n/output/en.json', { save: 'Save file' })
    git(dir, 'commit', '-q', '-am', 'file')
    const config = await mockLoadConfig()
    mockLoadConfig.mockResolvedValue({ ...config, targetLocales: ['en'], ai: { ...config.ai!, glossary: { en: { Datei: 'file' } } } })
    write(dir, 'i18n/output/en.json', { save: 'Save document' })
    expect(await qaHandler({ since: 'HEAD' })).toBe(1)

    write(dir, 'i18n/lock.json', {
      version: 7,
      entries: { 'app::save::::': { sourceHash: hash('Datei speichern'), targets: { en: hash('Save document') }, reviewed: { en: withAcceptedChecks(undefined, 'Save document', ['glossary']) } } },
    })
    loggerLog.mockClear()
    expect(await qaHandler({ since: 'HEAD' })).toBe(0)
    const lines = logged()
    expect(lines.some(line => line.includes('app::save'))).toBe(false)
    expect(lines).toContain('1 finding(s) accepted by review (show with --include-reviewed)')
  })

  it('does not report an error on an unchanged value', async () => {
    project()
    expect(await qaHandler({ since: 'HEAD' })).toBe(0)
    expect(logged().some(line => line.startsWith('placeholders'))).toBe(false)
  })

  it('counts a new key and a new output file as changed, and adds since and newFindings to --json', async () => {
    const dir = project()
    write(dir, 'i18n/source/app.json', { open: 'Kran öffnen', lift: 'Gabel heben', count: '{{count}} Kräne', check: 'Kran prüfen' })
    write(dir, 'i18n/output/en.json', { open: 'Open hoist', lift: 'Lift fork', count: 'Cranes', check: 'Check hoist' })
    write(dir, 'i18n/output/fr.json', { lift: 'Lever la Gabel' })
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    expect(await qaHandler({ since: 'main', json: true })).toBe(1)
    const parsed = z.object({ since: z.string(), newFindings: z.array(z.object({ locale: z.string(), id: z.string() })) })
      .parse(JSON.parse(String(stdout.mock.calls[0]![0])))
    stdout.mockRestore()
    expect(parsed.since).toBe('main')
    const ids = parsed.newFindings.map(finding => `${finding.locale} ${finding.id}`)
    expect(new Set(ids)).toEqual(new Set(['en app::check::::', 'fr app::lift::::']))
  })

  it('exits 2 for an unknown ref, outside a git repository, and with --baseline', async () => {
    project()
    expect(await qaHandler({ since: 'origin/release' })).toBe(2)
    expect(loggerError).toHaveBeenCalledWith(expect.stringMatching(/^qa --since: unknown git ref "origin\/release"; in a shallow clone, fetch it first \(git fetch origin release\)$/))

    project({ git: false })
    expect(await qaHandler({ since: 'HEAD' })).toBe(2)
    expect(loggerError).toHaveBeenCalledWith(expect.stringMatching(/is not in a git repository$/))

    expect(await qaHandler({ since: '--output=x' })).toBe(2)
    expect(loggerError).toHaveBeenCalledWith('qa --since: invalid git ref "--output=x"')

    expect(await qaHandler({ since: 'HEAD', baseline: 'qa-baseline.txt' })).toBe(2)
    expect(await qaHandler({ since: 'HEAD', writeBaseline: 'qa-baseline.txt' })).toBe(2)
    expect(loggerError).toHaveBeenCalledWith('--since cannot be combined with --baseline or --write-baseline')
  })
})
