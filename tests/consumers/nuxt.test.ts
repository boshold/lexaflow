import assert from 'node:assert/strict'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { assertInstalledProduct, currentConsumers } from './helpers/packages.ts'
import { consumerEnvironment, repositoryRoot, runProcess } from './helpers/process.ts'
import { currentNuxtConsumer, nuxtWorkspace } from './helpers/nuxt.ts'
import { startNuxtSSR, stopNuxtSSR } from './helpers/nuxt-services.ts'
import { inside } from './helpers/network.ts'

const Info = z.object({ name: z.string(), version: z.string(), directory: z.string(), entry: z.string() })
const Expected = z.record(z.string(), z.record(z.string(), z.union([z.string(), z.array(z.string())])))
const Graph = z.object({ library: Info, cli: Info, module: Info, cliLibrary: Info, moduleLibrary: Info, nuxt: Info, i18n: Info, vue: Info, runtime: Info, core: Info, runtimeVue: Info, runtimeCompiler: Info, buildCompiler: Info, productCompiler: Info, expectedByLocale: Expected })
const Parser = z.object({ versions: z.object({ vue: z.string(), runtime: z.string(), compiler: z.string() }), results: z.record(z.string(), z.object({ errors: z.array(z.number()), rendered: z.string().nullable(), renderError: z.boolean() })), plurals: z.record(z.string(), z.array(z.string())) })
let graph: z.infer<typeof Graph>
let env: NodeJS.ProcessEnv
let url: string

function text(html: string, id: string): string {
  const match = html.match(new RegExp(`<([a-z][\\w-]*)\\b[^>]*data-testid="${id}"[^>]*>([\\s\\S]*?)<\\/\\1>`))
  assert.ok(match, `Missing SSR selector ${id}`)
  return (match[2] ?? '').replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
}

async function nodeProgram(file: string, args: string[] = []) {
  return await runProcess(process.execPath, [join(nuxtWorkspace, file), ...args], { cwd: nuxtWorkspace, env })
}

beforeAll(async () => {
  await currentNuxtConsumer()
  env = await consumerEnvironment(nuxtWorkspace)
  const inspected = await nodeProgram('graph-probe.mjs')
  expect(inspected.code, inspected.stderr).toBe(0)
  graph = Graph.parse(JSON.parse(inspected.stdout))
  await rm(join(nuxtWorkspace, 'i18n/locales'), { recursive: true, force: true })
  await rm(join(nuxtWorkspace, '.lexaflow-lock.json'), { force: true })
  for (const args of [['--locales', 'en,pl'], ['--locales', 'en-GB', '--keys', 'region.message']]) {
    const generated = await runProcess(join(nuxtWorkspace, 'node_modules/.bin/lexaflow'), ['translate', '--mode', 'missing', ...args, '--json', '--non-interactive'], { cwd: nuxtWorkspace, env })
    expect(generated.code, generated.stderr).toBe(0)
    expect(z.object({ failed: z.literal(0), pending: z.literal(0) }).parse(JSON.parse(generated.stdout))).toEqual({ failed: 0, pending: 0 })
  }
  const built = await runProcess(join(nuxtWorkspace, 'node_modules/.bin/nuxt'), ['build'], { cwd: nuxtWorkspace, env, timeoutMs: 240_000, maxOutputBytes: 8_000_000 })
  expect(built.code, built.stderr).toBe(0)
  await writeFile(join(nuxtWorkspace, 'build.log'), built.stdout + built.stderr)
  url = (await startNuxtSSR()).url
}, 300_000)

afterAll(async () => { await stopNuxtSSR() })

describe('pinned installed Nuxt consumer', () => {
  it('resolves current products and distinct exact compiler/render graphs', async () => {
    const setup = await currentConsumers()
    for (const item of [graph.library, graph.cli, graph.module, graph.cliLibrary, graph.moduleLibrary]) {
      const artifact = setup.artifacts.find(candidate => candidate.name === item.name)
      assert.ok(artifact)
      await assertInstalledProduct(item.directory, artifact, nuxtWorkspace)
    }
    expect(graph.cliLibrary.directory).toBe(graph.library.directory)
    expect(graph.moduleLibrary.directory).toBe(graph.library.directory)
    expect(graph.nuxt.version).toBe('4.5.1')
    expect(graph.i18n.version).toBe('10.2.3')
    expect(graph.vue.version).toBe('3.5.40')
    expect(graph.runtimeVue.version).toBe('3.5.40')
    for (const item of [graph.runtime, graph.core, graph.runtimeCompiler, graph.buildCompiler]) expect(item.version).toBe('11.1.11')
    expect(graph.productCompiler.version).toBe('11.4.23')
    for (const item of [graph.nuxt, graph.i18n, graph.vue, graph.runtime, graph.runtimeCompiler, graph.buildCompiler, graph.productCompiler]) expect(inside(nuxtWorkspace, item.entry)).toBe(true)
    for (const locale of ['de', 'en', 'pl']) {
      for (const namespace of ['common', 'workshop', 'account']) {
        const contents = await readFile(join(nuxtWorkspace, `i18n/locales/${locale}/${namespace}.json`), 'utf8')
        expect(contents).not.toMatch(/\$(?:context|example|value|raw|note|maxLength)/)
        expect(contents).not.toContain('<x id=')
      }
    }
    const account = z.record(z.string(), z.unknown()).parse(JSON.parse(await readFile(join(nuxtWorkspace, 'i18n/locales/de/account.json'), 'utf8')))
    expect(z.array(z.unknown()).parse(account['profile.steps'])).toHaveLength(2)
    expect(account['profile.numericKeys.0']).toBe('Fach null')
    const unloadedEnglish = z.record(z.string(), z.unknown()).parse(JSON.parse(await readFile(join(nuxtWorkspace, 'i18n/locales/en/account.json'), 'utf8')))
    expect(unloadedEnglish['profile.form.name']).toBe('Display name')
    await writeFile(join(nuxtWorkspace, 'resolved-graph.json'), JSON.stringify(graph, null, 2))
  })

  it.each(['de', 'en', 'pl', 'en-GB'])('renders actual SSR messages, slots, arrays and all counts for %s', async locale => {
    const response = await fetch(`${url}/?locale=${locale}`)
    expect(response.status).toBe(200)
    const html = await response.text()
    const baseLocale = locale === 'en-GB' ? 'en' : locale
    const expected = graph.expectedByLocale[baseLocale]
    assert.ok(expected)
    const profile = graph.expectedByLocale[locale === 'de' ? 'de' : 'pl']
    assert.ok(profile)
    const scalar = { 'message-brand': 'brand', 'message-greeting': 'welcome', 'message-literal': 'symbols', 'message-workshop': 'workshopTitle', 'message-link': 'linkedWorkshop', 'message-quoted-link': 'quotedWorkshop', 'message-overlay': 'overlay', 'message-slot': 'slot' }
    for (const [selector, key] of Object.entries(scalar)) expect(text(html, selector)).toBe(expected[key])
    expect(text(html, 'message-region')).toBe(locale === 'en-GB' ? 'British region' : expected.region)
    expect(text(html, 'message-fallback')).toBe(profile.profileName)
    expect(text(html, 'hydrated')).toBe('false')
    expect(text(html, 'account-loaded')).toBe('false')
    const steps = z.array(z.string()).parse(profile.steps)
    expect(html).toMatch(/<ol\b[^>]*data-testid="message-array"[^>]*data-length="2"/)
    for (const [index, selector] of ['array-step', 'array-title', 'array-tip-first', 'array-tip-second'].entries()) expect(text(html, selector)).toBe(steps[index])
    const numeric = z.array(z.string()).parse(profile.numericKeys)
    expect(text(html, 'numeric-key-zero')).toBe(numeric[0])
    expect(text(html, 'numeric-key-one')).toBe(numeric[1])
    const rows = [...html.matchAll(/<tr\b[^>]*data-testid="count-row"[^>]*>[\s\S]*?<\/tr>/g)].map(match => match[0])
    expect(rows).toHaveLength(7)
    for (const [index, row] of rows.entries()) {
      for (const [selector, key] of Object.entries({ 'count-sheets': 'sheets', 'count-amount': 'amount', 'count-female': 'female', 'count-slotplural': 'slotPlural' })) expect(text(row, selector)).toBe(z.array(z.string()).parse(expected[key])[index])
    }
    const componentCounts = [0, 1, 2, 5, 22, 0.5, 1.5]
    const componentExpected = z.array(z.string()).length(componentCounts.length).parse(expected.slotPlural)
    for (const [index, count] of componentCounts.entries()) {
      const componentResponse = await fetch(`${url}/?locale=${locale}&count=${count}`)
      expect(componentResponse.status).toBe(200)
      const componentHtml = await componentResponse.text()
      expect(text(componentHtml, 'message-slotplural')).toBe(componentExpected[index])
      expect(text(componentHtml, 'slotplural-name')).toBe('Ada')
      expect(text(componentHtml, 'message-slot')).toBe(expected.slot)
      expect(text(componentHtml, 'slot-name')).toBe('Ada')
      expect(text(componentHtml, 'slot-link')).toBe(expected.workshopTitle)
      await writeFile(join(nuxtWorkspace, `ssr-${locale}-component-${count}.html`), componentHtml)
    }
    await writeFile(join(nuxtWorkspace, `ssr-${locale}.html`), html)
  })

  it('pins actual older/newer parser outcomes without normalizing whitespace', async () => {
    const older = await nodeProgram('parser-oracle.mjs', [join(nuxtWorkspace, 'package.json')])
    expect(older.code, older.stderr).toBe(0)
    const old = Parser.parse(JSON.parse(older.stdout))
    expect(old.versions).toEqual({ vue: '3.5.40', runtime: '11.1.11', compiler: '11.1.11' })
    const newer = await runProcess(process.execPath, ['--import', join(repositoryRoot, 'tests/setup/offline.mjs'), join(nuxtWorkspace, 'parser-oracle.mjs'), join(repositoryRoot, 'packages/lexaflow-library/package.json')], { cwd: repositoryRoot, env: { PATH: process.env.PATH, NO_COLOR: '1' } })
    expect(newer.code, newer.stderr).toBe(0)
    const modern = Parser.parse(JSON.parse(newer.stdout))
    expect(modern.versions).toEqual({ vue: '3.5.45', runtime: '11.4.23', compiler: '11.4.23' })
    for (const result of [old, modern]) {
      expect(result.results.linked?.rendered).toBe('Paper')
      expect(result.results.modified?.rendered).toBe('PAPER')
      expect(result.results.quoted?.rendered).toBe('Paper')
      expect(result.results.malformed?.errors.length).toBeGreaterThan(0)
      expect(result.plurals.edgeLiteral).toEqual(['Anhang: ', 'Anhänge: '])
      expect(result.plurals.edgePlain).toEqual(['Anhang:', 'Anhänge: '])
    }
    expect(old.results.malformed?.renderError).toBe(false)
    expect(old.results.malformed?.rendered).toBe('{name')
    expect(modern.results.malformed?.renderError).toBe(true)
    expect(old.results.linkedNewline?.rendered).toBe('')
    expect(old.results.linkedTab?.rendered).toBe('')
    expect(modern.results.linkedNewline?.rendered).toBe('Paper\nweiter')
    expect(modern.results.linkedTab?.rendered).toBe('Paper\tweiter')
    await writeFile(join(nuxtWorkspace, 'parser-profiles.json'), JSON.stringify({ older: old, standalone: modern }, null, 2))
  })

  it('rejects default HTML and malformed raw syntax, then prerenders explicit allowed HTML', async () => {
    const directory = join(nuxtWorkspace, '.cases/html')
    await rm(directory, { recursive: true, force: true })
    await mkdir(join(directory, 'i18n/locales'), { recursive: true })
    await mkdir(join(directory, 'app/pages'), { recursive: true })
    const config = { sourceLocale: 'de', targetLocales: ['en'], sourceFiles: ['source.de.json'], outputDir: 'i18n/locales', outputFormat: 'nuxt-i18n', interpolation: { prefix: '{', suffix: '}' } }
    const configPath = join(directory, 'lexaflow.config.mjs')
    await writeFile(join(directory, 'package.json'), '{"private":true,"type":"module"}')
    await writeFile(join(directory, 'source.de.json'), JSON.stringify({ 'html.message': { $value: '<b>Hallo {name}</b>', $raw: true } }))
    const execute = async (value: unknown) => {
      await writeFile(configPath, `export default ${JSON.stringify(value)}`)
      return await runProcess(join(nuxtWorkspace, 'node_modules/.bin/lexaflow'), ['--config', configPath, 'translate', '--mode', 'missing', '--json', '--non-interactive'], { cwd: directory, env })
    }
    const rejected = await execute(config)
    expect(rejected.code).not.toBe(0)
    expect(z.object({ error: z.object({ code: z.literal('SOURCE_INVALID') }) }).parse(JSON.parse(rejected.stdout)).error.code).toBe('SOURCE_INVALID')
    await expect(readFile(join(directory, 'i18n/locales/en.json'))).rejects.toThrow()
    const allowed = await execute({ ...config, validation: { htmlMessages: 'allow' } })
    expect(allowed.code, allowed.stderr).toBe(0)
    expect(JSON.parse(await readFile(join(directory, 'i18n/locales/en.json'), 'utf8'))).toEqual({ 'html.message': '<b>Hallo {name}</b>' })
    await writeFile(join(directory, 'app/pages/index.vue'), '<template><main data-testid="allowed-html" v-html="$t(\'html.message\', { name: \'Ada\' })" /></template>')
    await writeFile(join(directory, 'i18n/i18n.config.ts'), 'export default defineI18nConfig(() => ({ legacy: false, locale: "en", flatJson: true, missingWarn: false, fallbackWarn: false }))')
    await writeFile(join(directory, 'nuxt.config.mjs'), `export default { rootDir:${JSON.stringify(directory)}, workspaceDir:${JSON.stringify(directory)}, buildDir:${JSON.stringify(join(directory, '.nuxt'))}, devtools:{enabled:false}, telemetry:false, modules:['@nuxtjs/i18n'], postcss:{plugins:{cssnano:{preset:'default'}}}, i18n:{strategy:'no_prefix',defaultLocale:'en',detectBrowserLanguage:false,langDir:'locales',locales:[{code:'en',file:'en.json'}],vueI18n:'./i18n.config.ts',compilation:{strictMessage:false,escapeHtml:false}}, nitro:{preset:'node-server',prerender:{routes:['/']}} }`)
    const built = await runProcess(join(nuxtWorkspace, 'node_modules/.bin/nuxt'), ['build', directory], { cwd: directory, env, timeoutMs: 240_000, maxOutputBytes: 8_000_000 })
    expect(built.code, built.stdout + built.stderr).toBe(0)
    const html = await readFile(join(directory, '.output/public/index.html'), 'utf8')
    expect(html).toContain('<b>Hallo Ada</b>')
    const rawDirectory = join(nuxtWorkspace, '.cases/raw')
    await rm(rawDirectory, { recursive: true, force: true })
    await mkdir(rawDirectory, { recursive: true })
    await writeFile(join(rawDirectory, 'source.de.json'), JSON.stringify({ broken: { $value: 'Raw {name}', $raw: true } }))
    const rawConfig = join(rawDirectory, 'lexaflow.config.mjs')
    await writeFile(rawConfig, `export default ${JSON.stringify({ ...config, outputDir: 'out' })}`)
    const generated = await runProcess(join(nuxtWorkspace, 'node_modules/.bin/lexaflow'), ['--config', rawConfig, 'translate', '--json', '--non-interactive'], { cwd: rawDirectory, env })
    expect(generated.code, generated.stderr).toBe(0)
    const beforeValidation = await readFile(join(rawDirectory, '.lexaflow-lock.json'), 'utf8')
    await writeFile(join(rawDirectory, 'out/en.json'), JSON.stringify({ broken: '{name' }))
    const invalid = await runProcess(join(nuxtWorkspace, 'node_modules/.bin/lexaflow'), ['--config', rawConfig, 'validate', '--json'], { cwd: rawDirectory, env })
    expect(invalid.code).not.toBe(0)
    expect(invalid.stdout).toContain('MESSAGE_SYNTAX_INVALID')
    expect(JSON.parse(await readFile(join(rawDirectory, 'out/en.json'), 'utf8'))).toEqual({ broken: '{name' })
    expect(await readFile(join(rawDirectory, '.lexaflow-lock.json'), 'utf8')).toBe(beforeValidation)
  }, 300_000)
})
