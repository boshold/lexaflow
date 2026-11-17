import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Writable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createEngine, parseGroupLock, serializeGroupLock } from '@bosdev/lexaflow-library'
import type { TranslationAdapter } from '@bosdev/lexaflow-library'
import { createRuntimeHandlers } from '../../src/cli/grouped-runtime.js'
import { createJsonReporter } from '../../src/cli/json-reporter.js'

const dirs: string[] = []
afterEach(() => { vi.unstubAllEnvs(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
function git(dir: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, stdio: 'ignore' })
}
function write(dir: string, file: string, value: unknown): void {
  mkdirSync(join(dir, file, '..'), { recursive: true })
  writeFileSync(join(dir, file), JSON.stringify(value))
}
function project(options: { git?: boolean; outputDir?: string } = {}) {
  const cwd = mkdtempSync(resolve('.qa-since-'))
  dirs.push(cwd)
  write(cwd, 'source/app.json', { open: 'Kran öffnen', lift: 'Gabel heben', count: '{{count}} Kräne' })
  write(cwd, 'out/en.json', { open: 'Open hoist', lift: 'Lift fork', count: '{{count}} cranes' })
  if (options.git !== false) { git(cwd, 'init', '-q', '-b', 'main'); git(cwd, 'add', '.'); git(cwd, 'commit', '-q', '-m', 'initial') }
  const adapter: TranslationAdapter = {
    name: 'fake', checkStatus: async () => ({ available: true }), validateConfig() {},
    translateBatch: async request => ({ translations: request.texts.map(text => ({ id: text.id, translatedValue: text.value })) }),
    review: async request => ({ corrections: [], confirmedIds: request.texts.map(text => text.id), failed: 0, dropped: 0, notSent: 0 }),
  }
  const engine = createEngine({ sourceLocale: 'de', targetLocales: ['en', 'fr'], sourceFiles: ['source/app.json'], outputFormat: 'i18next', outputDir: options.outputDir ?? 'out', lockFile: 'lock.json', adapter,
    ai: { provider: 'google', glossary: { en: { Kran: 'crane', Gabel: 'fork' }, fr: { Gabel: 'fourche' } } },
  }, { cwd })
  async function qa(input: Record<string, unknown> = {}) {
    let stdout = ''
    const reporter = createJsonReporter({ json: true, stdout: new Writable({ write(chunk: Buffer, _encoding, done) { stdout += chunk.toString(); done() } }), stderr: new Writable({ write(_chunk, _encoding, done) { done() } }) })
    const handlers = createRuntimeHandlers({ cwd, reporter, dependencies: { engineFactory: async () => ({ engine, sourceLocale: 'de' }) } })
    const code = await handlers.qa({ ...input, json: true })
    return { code, json: JSON.parse(stdout) }
  }
  return { cwd, engine, qa }
}

describe('public grouped QA since', () => {
  it('reports only changed values while checking the whole selected catalog', async () => {
    const f = project()
    expect((await f.qa()).code).toBe(0)
    expect((await f.qa({ since: 'HEAD' })).json).toMatchObject({ since: 'HEAD', newFindings: [] })
    write(f.cwd, 'out/en.json', { open: 'Open hoist', lift: 'Lift prong', count: '{{count}} cranes' })
    const result = await f.qa({ since: 'HEAD' })
    expect(result.code).toBe(1)
    expect(result.json.newFindings).toEqual([expect.objectContaining({ key: 'lift', check: 'glossary' })])
  })
  it('preserves accepted findings through GroupId review memory', async () => {
    const f = project()
    await f.engine.adopt({ locales: ['en'] })
    const file = join(f.cwd, 'lock.json')
    const lock = parseGroupLock(readFileSync(file, 'utf8'), file)
    for (const group of Object.values(lock.groups)) if (group.targets.en) group.targets.en.origin = 'machine'
    writeFileSync(file, serializeGroupLock(lock))
    await f.engine.review({ locales: ['en'], checks: ['glossary'] })
    write(f.cwd, 'out/en.json', { open: 'Open hoist', lift: 'Lift fork', count: '{{count}} cranes' })
    const result = await f.qa({ since: 'HEAD' })
    expect(result.code, JSON.stringify(result.json)).toBe(0)
    expect(result.json.reviewed).toBeGreaterThan(0)
    expect(result.json.findings.some((finding: { reviewed?: boolean }) => finding.reviewed)).toBe(true)
  })
  it('counts new keys and newly created locale outputs and returns portable IDs', async () => {
    const f = project()
    write(f.cwd, 'source/app.json', { open: 'Kran öffnen', lift: 'Gabel heben', count: '{{count}} Kräne', check: 'Kran prüfen' })
    write(f.cwd, 'out/en.json', { open: 'Open hoist', lift: 'Lift fork', count: '{{count}} cranes', check: 'Check hoist' })
    write(f.cwd, 'out/fr.json', { lift: 'Lever la Gabel' })
    const result = await f.qa({ since: 'main' })
    expect(result.code).toBe(1)
    expect(result.json.newFindings).toEqual(expect.arrayContaining([expect.objectContaining({ locale: 'en', id: '["app",["check"]]' }), expect.objectContaining({ locale: 'fr', id: '["app",["lift"]]' })]))
  })
  it('rejects unknown refs, missing Git roots, unsafe refs and baseline combinations', async () => {
    const f = project()
    expect((await f.qa({ since: 'origin/release' })).code).toBe(2)
    expect((await f.qa({ since: '--output=x' })).code).toBe(2)
    expect((await f.qa({ since: 'HEAD', baseline: 'old' })).code).toBe(2)
    expect((await f.qa({ since: 'HEAD', writeBaseline: 'new' })).code).toBe(2)
    vi.stubEnv('GIT_CEILING_DIRECTORIES', process.cwd())
    expect((await project({ git: false }).qa({ since: 'HEAD' })).code).toBe(2)
  })
  it('rejects output paths outside the Git root', async () => {
    const outside = mkdtempSync(resolve('.qa-outside-')); dirs.push(outside)
    const f = project({ outputDir: outside })
    write(outside, 'en.json', { open: 'Open hoist' })
    expect((await f.qa({ since: 'HEAD' })).code).toBe(2)
  })
})
