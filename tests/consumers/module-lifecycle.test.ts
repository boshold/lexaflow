import assert from 'node:assert/strict'
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { currentNuxtConsumer, nuxtWorkspace } from './helpers/nuxt.ts'
import { consumerEnvironment, runProcess } from './helpers/process.ts'

const Outcome = z.object({ ok: z.boolean(), code: z.string().nullable().optional(), cwd: z.string() })
const cases = join(nuxtWorkspace, '.cases/module-lifecycle')
const source = { greeting: 'Hallo {{name}}' }
let env: NodeJS.ProcessEnv

interface FixtureOptions { optIn?: boolean; behavior?: string; target?: string; source?: unknown; translation?: Record<string, unknown> }

async function fixture(name: string, options: FixtureOptions = {}) {
  const root = join(cases, name)
  const sibling = join(cases, `${name}-sibling`)
  await mkdir(join(root, 'app'), { recursive: true })
  await mkdir(join(root, 'out'), { recursive: true })
  await mkdir(sibling, { recursive: true })
  await writeFile(join(sibling, 'source.de.json'), '{"canary":"Sibling source"}')
  await writeFile(join(sibling, '.lexaflow-lock.json'), 'sibling-lock-canary')
  await writeFile(join(root, 'package.json'), '{"private":true,"type":"module"}')
  await writeFile(join(root, 'app/app.vue'), '<template><main>Installed module lifecycle</main></template>')
  await writeFile(join(root, 'source.de.json'), JSON.stringify(options.source ?? source))
  if (options.target !== undefined) await writeFile(join(root, 'out/en.json'), options.target)
  await cp(join(nuxtWorkspace, 'lifecycle-adapter.mjs'), join(root, 'adapter.mjs'))
  const config = { sourceLocale: 'de', targetLocales: ['en'], sourceFiles: ['source.de.json'], outputDir: 'out', outputFormat: 'nuxt-i18n', translation: { retries: 0, ...options.translation } }
  await writeFile(join(root, 'lexaflow.config.mjs'), `import { adapter } from './adapter.mjs'; export default {...${JSON.stringify(config)}, adapter:adapter(import.meta.dirname,${JSON.stringify(options.behavior ?? 'success')})}`)
  await writeFile(join(root, 'nuxt.config.mjs'), `import lexaflow from './lexaflow.config.mjs'; export default {rootDir:import.meta.dirname,workspaceDir:import.meta.dirname,devtools:{enabled:false},telemetry:false,postcss:{plugins:{cssnano:{preset:'default'}}},modules:['@bosdev/lexaflow-nuxt'],lexaflow:{...lexaflow,translateOnBuild:${options.optIn ?? false}},nitro:{preset:'node-server'}}`)
  return { root, sibling }
}

async function probe(f: Awaited<ReturnType<typeof fixture>>, operation = 'hook') {
  const result = await runProcess(process.execPath, [join(nuxtWorkspace, 'lifecycle-probe.mjs'), f.root, operation], { cwd: f.sibling, env, timeoutMs: 240_000, maxOutputBytes: 8_000_000 })
  expect(result.code, result.stdout + result.stderr).toBe(0)
  const marker = 'LIFECYCLE_RESULT='
  const line = result.stdout.split('\n').find(value => value.includes(marker))
  assert.ok(line, result.stdout + result.stderr)
  const outcome = Outcome.parse(JSON.parse(line.slice(line.indexOf(marker) + marker.length)))
  expect(outcome.cwd).toBe(f.sibling)
  expect(await readFile(join(f.sibling, 'source.de.json'), 'utf8')).toBe('{"canary":"Sibling source"}')
  expect(await readFile(join(f.sibling, '.lexaflow-lock.json'), 'utf8')).toBe('sibling-lock-canary')
  return outcome
}

async function events(root: string): Promise<string[]> {
  try {
    return (await readFile(join(root, 'provider.jsonl'), 'utf8')).trim().split('\n').map(line => z.object({ event: z.string() }).parse(JSON.parse(line)).event)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return []
    throw error
  }
}

beforeAll(async () => {
  await currentNuxtConsumer()
  env = await consumerEnvironment(nuxtWorkspace)
  await rm(cases, { recursive: true, force: true })
})

describe('installed Nuxt module lifecycle', () => {
  it('builds with missing output from a sibling cwd without provider readiness or writes', async () => {
    const f = await fixture('default-missing', { behavior: 'unready' })
    expect(await probe(f, 'build')).toMatchObject({ ok: true })
    expect(await events(f.root)).toEqual([])
    await expect(readFile(join(f.root, 'out/en.json'))).rejects.toThrow()
    await expect(readFile(join(f.root, '.lexaflow-lock.json'))).rejects.toThrow()
    const checked = await runProcess(join(nuxtWorkspace, 'node_modules/.bin/lexaflow'), ['--config', join(f.root, 'lexaflow.config.mjs'), 'translate', '--check', '--mode', 'missing', '--locales', 'en', '--json', '--non-interactive'], { cwd: f.root, env })
    expect(checked.code, checked.stdout + checked.stderr).toBe(3)
    expect(z.object({ pending: z.literal(1), failed: z.literal(0) }).parse(JSON.parse(checked.stdout))).toEqual({ pending: 1, failed: 0 })
    await expect(readFile(join(f.root, 'out/en.json'))).rejects.toThrow()
    await expect(readFile(join(f.root, '.lexaflow-lock.json'))).rejects.toThrow()
    expect(await events(f.root)).toEqual([])
  }, 300_000)

  it('permits stale and human-protected output offline; opted-in protected work remains pending', async () => {
    const f = await fixture('protected', { optIn: true })
    expect(await probe(f)).toMatchObject({ ok: true })
    await writeFile(join(f.root, 'out/en.json'), JSON.stringify({ greeting: 'Human {name}' }))
    await writeFile(join(f.root, 'source.de.json'), JSON.stringify({ greeting: 'Hallo again {{name}}' }))
    const configPath = join(f.root, 'nuxt.config.mjs')
    const optedIn = await readFile(configPath, 'utf8')
    await writeFile(configPath, optedIn.replace('translateOnBuild:true', 'translateOnBuild:false'))
    await rm(join(f.root, 'provider.jsonl'))
    expect(await probe(f)).toMatchObject({ ok: true })
    expect(await events(f.root)).toEqual([])
    await writeFile(configPath, optedIn)
    expect(await probe(f)).toMatchObject({ ok: false, code: 'TRANSLATIONS_PENDING' })
    expect(JSON.parse(await readFile(join(f.root, 'out/en.json'), 'utf8'))).toEqual({ greeting: 'Human {name}' })
    expect(await events(f.root)).toEqual([])
  })

  it.each([
    ['malformed', '{', 'OUTPUT_INVALID'],
    ['structural', '{"greeting":"Missing interpolation"}', 'QA_FINDINGS'],
  ])('rejects %s present output before provider work', async (name, target, code) => {
    const f = await fixture(name, { optIn: true, target })
    expect(await probe(f)).toMatchObject({ ok: false, code })
    expect(await events(f.root)).toEqual([])
    expect(await readFile(join(f.root, 'out/en.json'), 'utf8')).toBe(target)
  })

  it.each(['source', 'config'])('rejects invalid %s before provider readiness', async kind => {
    const f = await fixture(`invalid-${kind}`, { optIn: true })
    if (kind === 'source') await writeFile(join(f.root, 'source.de.json'), '{')
    else {
      const path = join(f.root, 'lexaflow.config.mjs')
      await writeFile(path, (await readFile(path, 'utf8')).replace('"targetLocales":["en"]', '"targetLocales":42'))
    }
    expect(await probe(f)).toMatchObject({ ok: false, code: kind === 'source' ? 'SOURCE_INVALID' : 'CONFIG_INVALID' })
    expect(await events(f.root)).toEqual([])
  })

  it('allows successful opted-in translation through a full build, then skips readiness without pending work', async () => {
    const f = await fixture('success', { optIn: true })
    expect(await probe(f, 'build')).toMatchObject({ ok: true })
    expect(await events(f.root)).toContain('batch')
    expect(JSON.parse(await readFile(join(f.root, 'out/en.json'), 'utf8'))).toEqual({ greeting: 'Hello {name}' })
    await rm(join(f.root, 'provider.jsonl'))
    const path = join(f.root, 'lexaflow.config.mjs')
    await writeFile(path, (await readFile(path, 'utf8')).replace('"success"', '"unready"'))
    expect(await probe(f)).toMatchObject({ ok: true })
    expect(await events(f.root)).toEqual([])
  }, 300_000)

  it.each([['failed', 'PROVIDER_ERROR'], ['budget', 'BUDGET_STOPPED'], ['quota', 'QUOTA_STOPPED'], ['unready', 'PROVIDER_NOT_READY']])('blocks opted-in %s work with a typed code', async (behavior, code) => {
    const f = await fixture(behavior, { optIn: true, behavior })
    expect(await probe(f)).toMatchObject({ ok: false, code })
    expect(await events(f.root)).toContain(behavior === 'unready' ? 'status' : 'batch')
    await expect(readFile(join(f.root, 'out/en.json'))).rejects.toThrow()
  })
})
