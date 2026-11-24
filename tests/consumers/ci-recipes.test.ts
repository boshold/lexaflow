import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { z } from 'zod'
import { currentConsumers } from './helpers/packages.ts'
import { consumerEnvironment, repositoryRoot, runProcess, workRoot } from './helpers/process.ts'

const workspace = join(workRoot, 'api')
const binary = join(workspace, 'node_modules/.bin/lexaflow')
const projects: string[] = []
const Report = z.object({ translated: z.number(), pending: z.number(), failed: z.number(), sourceFilesWritten: z.number(), diagnostics: z.array(z.object({ code: z.string() })).optional() }).passthrough()
const Output = z.record(z.string(), z.unknown())
const flags = ['--provider', 'ai', '--ai-provider', 'anthropic', '--mode', 'missing', '--human-edits', 'preserve', '--non-interactive', '--json']
const evidence: unknown[] = []

beforeAll(async () => { await currentConsumers() })
afterAll(async () => {
  await writeFile(join(workRoot, 'ci-recipes-evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`)
  for (const cwd of projects) await rm(cwd, { recursive: true, force: true })
})

async function project() {
  await mkdir(join(workspace, 'projects'), { recursive: true })
  const cwd = await mkdtemp(join(workspace, 'projects/ci-recipes-'))
  projects.push(cwd)
  await mkdir(join(cwd, 'bin'))
  await writeFile(join(cwd, 'bin/pnpm'), '#!/usr/bin/env bash\n[[ "$1" == exec ]] || exit 2\nshift\nexec "$LEXAFLOW_RECIPE_BINARY" "${@:2}"\n')
  await chmod(join(cwd, 'bin/pnpm'), 0o700)
  const base = await consumerEnvironment(workspace)
  const env = { ...base, PATH: `${join(cwd, 'bin')}:${base.PATH}:${process.env.PATH ?? ''}`, LEXAFLOW_MAX_COST: '2', LEXAFLOW_RECIPE_BINARY: binary, NODE_OPTIONS: `${base.NODE_OPTIONS} --import=${join(workspace, 'programs/recipe-preload.mjs')}` }
  await writeFile(join(cwd, 'lexaflow.config.ts'), `export default { sourceLocale:'de', targetLocales:['en','fr','pl'], sourceFiles:['source.de.json'], outputDir:'locales', outputFormat:'vue-i18n', lockFile:'.lexaflow-lock.json', adapter:'ai', ai:{provider:'anthropic',review:false}, translation:{retries:0} }\n`)
  const source = { stale: 'Alter Text', human: 'Menschlicher Text', count: 'Anzahl Dinge' }
  await writeFile(join(cwd, 'source.de.json'), JSON.stringify(source))
  const run = async (args: string[], extra: NodeJS.ProcessEnv = {}) => await runProcess(binary, ['translate', ...args], { cwd, env: { ...env, ...extra } })
  const baseline = await run(flags)
  expect(baseline.code, baseline.stderr || baseline.stdout).toBe(0)
  await rm(join(cwd, 'requests.jsonl'))
  return { cwd, env, run, source }
}

async function target(cwd: string, locale: string) {
  return Output.parse(JSON.parse(await readFile(join(cwd, `locales/${locale}.json`), 'utf8')))
}

async function recipe(cwd: string, env: NodeJS.ProcessEnv, scope: string) {
  return await runProcess('bash', [join(repositoryRoot, 'examples/ci/translate.sh'), scope], { cwd, env })
}

describe('installed CLI consumer CI recipes', () => {
  it.each(['pr', 'all'])('%s fills only absence and preserves present invalid/stale/human/untracked/count output', async scope => {
    const { cwd, env, run, source } = await project()
    const beforeLock = await readFile(join(cwd, '.lexaflow-lock.json'), 'utf8')
    await writeFile(join(cwd, 'source.de.json'), JSON.stringify({ ...source, stale: 'Neuer Text', count: { $one: '{{count}} Ding', $other: '{{count}} Dinge' }, empty: 'Nicht leer', invalid: 'Hallo {{name}}', untracked: 'Nicht erfasst', missing: 'Fehlender Text' }))
    const present: Record<string, Record<string, unknown>> = {}
    for (const locale of ['en', 'fr', 'pl']) {
      present[locale] = { ...await target(cwd, locale), human: 'Edited by a person', count: 'Existing incomplete count', empty: '', invalid: 'Wrong {other}', untracked: 'Untracked words' }
      await writeFile(join(cwd, `locales/${locale}.json`), JSON.stringify(present[locale]))
    }
    const result = await recipe(cwd, env, scope)
    expect(result.code, result.stderr).toBe(1)
    const report = Report.parse(JSON.parse(await readFile(join(cwd, 'translation-artifact/result.json'), 'utf8')))
    expect(report).toMatchObject({ translated: scope === 'pr' ? 1 : 3, pending: 0, failed: 0, sourceFilesWritten: 1 })
    const localeReport = z.object({ perLocale: z.record(z.string(), z.unknown()) })
    const expectedLocales = scope === 'pr' ? ['en'] : ['en', 'fr', 'pl']
    expect(Object.keys(localeReport.parse(report.usage).perLocale).sort()).toEqual(expectedLocales)
    expect(Object.keys(localeReport.parse(report.estimate).perLocale).sort()).toEqual(expectedLocales)
    expect(report.diagnostics?.length).toBeGreaterThan(0)
    for (const locale of ['en', 'fr', 'pl']) {
      const selected = scope === 'all' || locale === 'en'
      expect(await target(cwd, locale)).toEqual({ ...present[locale], ...(selected ? { missing: `Translated ${locale} Fehlender Text` } : {}) })
      expect(await readFile(join(cwd, `translation-artifact/locales/${locale}.json`), 'utf8')).toBe(await readFile(join(cwd, `locales/${locale}.json`), 'utf8'))
    }
    const requests = (await readFile(join(cwd, 'requests.jsonl'), 'utf8')).trim().split('\n').map(line => z.object({ locale: z.string(), keys: z.array(z.string()) }).parse(JSON.parse(line)))
    expect(requests.map(request => request.locale).sort()).toEqual(scope === 'pr' ? ['en'] : ['en', 'fr', 'pl'])
    expect(requests.every(request => request.keys.every(key => key === 'missing'))).toBe(true)
    expect(await readFile(join(cwd, 'translation-artifact/exit-code'), 'utf8')).toBe('1\n')
    expect(await readFile(join(cwd, 'translation-artifact/.lexaflow-lock.json'), 'utf8')).toBe(await readFile(join(cwd, '.lexaflow-lock.json'), 'utf8'))
    const second = await run([...flags, ...(scope === 'pr' ? ['--locales', 'en'] : [])])
    expect(second.code).toBe(1)
    expect(Report.parse(JSON.parse(second.stdout))).toMatchObject({ translated: 0, pending: 0, failed: 0 })
    const lockSchema = z.object({ version: z.literal(8), groups: z.record(z.string(), z.unknown()) })
    const originalGroups = lockSchema.parse(JSON.parse(beforeLock)).groups
    const currentGroups = lockSchema.parse(JSON.parse(await readFile(join(cwd, '.lexaflow-lock.json'), 'utf8'))).groups
    for (const [id, state] of Object.entries(originalGroups)) expect(currentGroups[id]).toEqual(state)
    expect(Object.keys(currentGroups).length).toBe(Object.keys(originalGroups).length + 1)
    evidence.push({ scope, exit: result.code, report, requests })
  })

  it('presence and staleness alone succeed and guidance does not trigger missing-mode refresh', async () => {
    const { cwd, run, source } = await project()
    const before = await readFile(join(cwd, 'locales/en.json'), 'utf8')
    await writeFile(join(cwd, 'source.de.json'), JSON.stringify({ ...source, stale: 'Anderer Text' }))
    const config = await readFile(join(cwd, 'lexaflow.config.ts'), 'utf8')
    await writeFile(join(cwd, 'lexaflow.config.ts'), config.replace("review:false", "review:false,formality:'more',glossary:{en:{Text:'Copy'}}"))
    const result = await run([...flags, '--locales', 'en'])
    expect(result.code, result.stderr || result.stdout).toBe(0)
    expect(Report.parse(JSON.parse(result.stdout))).toMatchObject({ translated: 0, pending: 0, failed: 0 })
    expect(await readFile(join(cwd, 'locales/en.json'), 'utf8')).toBe(before)
    await expect(readFile(join(cwd, 'requests.jsonl'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.each(['--force', '--prune', '--reset-lock'])('rejects incompatible missing-mode %s before writes', async incompatible => {
    const { cwd, run } = await project()
    const before = await readFile(join(cwd, '.lexaflow-lock.json'), 'utf8')
    const result = await run([...flags, incompatible])
    expect(result.code).not.toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({ error: expect.objectContaining({ code: 'INVALID_OPTIONS' }) })
    expect(await readFile(join(cwd, '.lexaflow-lock.json'), 'utf8')).toBe(before)
  })

  it('incremental force preserves then explicitly replaces human output', async () => {
    const { cwd, run } = await project()
    await writeFile(join(cwd, 'locales/en.json'), JSON.stringify({ ...await target(cwd, 'en'), human: 'Human wording' }))
    const args = ['--provider', 'ai', '--ai-provider', 'anthropic', '--mode', 'incremental', '--locales', 'en', '--keys', 'human', '--force', '--non-interactive', '--json']
    const preserve = await run([...args, '--human-edits', 'preserve'])
    expect(preserve.code).toBe(1)
    expect((await target(cwd, 'en')).human).toBe('Human wording')
    const replace = await run([...args, '--human-edits', 'replace'])
    expect(replace.code, replace.stderr || replace.stdout).toBe(0)
    expect((await target(cwd, 'en')).human).toBe('Translated en Menschlicher Text')
  })

  it.each(['budget', 'quota'])('retains successful output and hidden recovery evidence on %s stop', async stop => {
    const { cwd, env, source } = await project()
    await writeFile(join(cwd, 'source.de.json'), JSON.stringify({ ...source, missing: 'Fehlender Text' }))
    // A byte-only evidence marker; it is not claimed to be a valid recovery journal.
    await writeFile(join(cwd, '.lexaflow-lock.json.recipe-evidence'), 'retained evidence\n')
    const result = await recipe(cwd, { ...env, RECIPE_STOP: stop }, 'all')
    expect(result.code, result.stderr).toBe(4)
    const report = Report.parse(JSON.parse(await readFile(join(cwd, 'translation-artifact/result.json'), 'utf8')))
    expect(report.translated).toBe(1)
    expect(report.pending).toBe(2)
    expect((await target(cwd, 'en')).missing).toBe('Translated en Fehlender Text')
    expect((await target(cwd, 'fr')).missing).toBeUndefined()
    expect(await readFile(join(cwd, 'translation-artifact/.lexaflow-lock.json.recipe-evidence'), 'utf8')).toBe('retained evidence\n')
    expect(await readFile(join(cwd, 'translation-artifact/.lexaflow-lock.json'), 'utf8')).toBe(await readFile(join(cwd, '.lexaflow-lock.json'), 'utf8'))
    expect(await readFile(join(cwd, 'translation-artifact/exit-code'), 'utf8')).toBe('4\n')
    evidence.push({ stop, exit: result.code, report })
  })

  it('refuses an existing artifact snapshot before translation', async () => {
    const { cwd, env } = await project()
    await mkdir(join(cwd, 'translation-artifact'))
    await writeFile(join(cwd, 'translation-artifact/retained'), 'previous snapshot')
    const result = await recipe(cwd, env, 'all')
    expect(result.code).toBe(2)
    expect(await readFile(join(cwd, 'translation-artifact/retained'), 'utf8')).toBe('previous snapshot')
    await expect(readFile(join(cwd, 'requests.jsonl'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('recovers a killed installed writer before acknowledging possible duplicate provider charges', async () => {
    const uninterrupted = await project()
    const interrupted = await project()
    const missing = ['--mode', 'missing', '--non-interactive', '--json']
    for (const fixture of [uninterrupted, interrupted]) {
      await writeFile(join(fixture.cwd, 'source.de.json'), JSON.stringify({ ...fixture.source, extra: 'Neu' }))
      await writeFile(join(fixture.cwd, 'locales/en.json'), JSON.stringify({ ...await target(fixture.cwd, 'en'), human: 'Hand edited' }))
    }
    const reference = await uninterrupted.run(missing)
    expect(reference.code, reference.stderr || reference.stdout).toBe(0)
    const killed = await interrupted.run(missing, {
      NODE_OPTIONS: `${interrupted.env.NODE_OPTIONS} --import=${join(workspace, 'programs/crash-after-locale.mjs')}`,
    })
    expect(killed.code).not.toBe(0)
    const recover = (...options: string[]) => runProcess(binary, ['recover', '--json', ...options], interrupted)
    const requests = () => readFile(join(interrupted.cwd, 'requests.jsonl'), 'utf8')
    const before = await requests()
    const inspection = await recover('--dry-run')
    expect(JSON.parse(inspection.stdout)).toMatchObject({ pending: true, outcome: 'after', providerCost: 'unknown' })
    const repaired = await recover()
    expect(repaired.code).toBe(1)
    expect(JSON.parse(repaired.stdout)).toMatchObject({ recovered: true, outcome: 'after', providerCost: 'unknown' })
    const blocked = await interrupted.run(missing)
    expect(blocked.code).toBe(1)
    expect(Report.parse(JSON.parse(blocked.stdout)).diagnostics).toContainEqual({ code: 'PROVIDER_COST_UNKNOWN' })
    expect(await requests()).toBe(before)
    const accepted = await recover('--acknowledge-provider-cost')
    expect(accepted.code).toBe(0)
    expect(JSON.parse(accepted.stdout)).toMatchObject({ recovered: false, providerCost: 'acknowledged' })
    expect(JSON.parse((await recover('--acknowledge-provider-cost')).stdout)).toEqual({ recovered: false, revision: null, outcome: 'none' })
    expect((await interrupted.run(missing)).code).toBe(0)
    for (const locale of ['de', 'en', 'fr', 'pl']) {
      expect(await target(interrupted.cwd, locale)).toEqual(await target(uninterrupted.cwd, locale))
    }
    expect((await target(interrupted.cwd, 'en')).human).toBe('Hand edited')
    expect(await readFile(join(interrupted.cwd, '.lexaflow-lock.json'), 'utf8')).toBe(await readFile(join(uninterrupted.cwd, '.lexaflow-lock.json'), 'utf8'))
    const replayed = (await requests()).slice(before.length).trim().split('\n').map(line => z.object({ locale: z.string() }).parse(JSON.parse(line)).locale)
    expect(replayed).toEqual(['fr', 'pl'])
  })

  it('keeps both workflow templates inactive, guarded and artifact uploads unconditional', async () => {
    for (const name of ['translation-pr', 'translation-all']) {
      const text = await readFile(join(repositoryRoot, `examples/ci/${name}.yml`), 'utf8')
      const workflow = z.object({ permissions: z.object({ contents: z.literal('read'), packages: z.literal('read') }).strict(), jobs: z.object({ translate: z.object({ environment: z.literal('trusted-translation'), if: z.string().optional(), steps: z.array(z.record(z.string(), z.unknown())) }) }) }).parse(parse(text))
      const steps = workflow.jobs.translate.steps
      expect(steps.filter(step => JSON.stringify(step).includes('NODE_AUTH_TOKEN'))).toEqual([expect.objectContaining({ run: 'corepack pnpm install --frozen-lockfile', env: { NODE_AUTH_TOKEN: '${{ github.token }}' } })])
      expect(steps.find(step => typeof step.uses === 'string' && step.uses.startsWith('actions/upload-artifact@'))).toMatchObject({ if: 'always()', with: { path: 'translation-artifact/', 'include-hidden-files': true } })
      expect(steps.find(step => typeof step.run === 'string' && step.run.startsWith('bash examples/ci/translate.sh'))).toMatchObject({ run: `bash examples/ci/translate.sh ${name === 'translation-pr' ? 'pr' : 'all'}`, env: { ANTHROPIC_API_KEY: '${{ secrets.ANTHROPIC_API_KEY }}', LEXAFLOW_MAX_COST: '2' } })
      if (name === 'translation-pr') expect(workflow.jobs.translate.if).toContain('head.repo.full_name == github.repository')
      expect(text).not.toContain('pull_request_target')
    }
    const syntax = await runProcess('bash', ['-n', join(repositoryRoot, 'examples/ci/translate.sh')], { cwd: repositoryRoot })
    expect(syntax.code).toBe(0)
  })
})
