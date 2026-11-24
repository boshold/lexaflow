import assert from 'node:assert/strict'
import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { ConsumerBrowser } from './helpers/browser.ts'
import { currentNuxtConsumer, nuxtWorkspace } from './helpers/nuxt.ts'
import { alive, nuxtDevLogs, poll, startNuxtDev, startNuxtSSR, stopNuxtDev, stopNuxtSSR, withServiceCleanup } from './helpers/nuxt-services.ts'
import { consumerEnvironment, consumersRoot, repositoryRoot, runProcess } from './helpers/process.ts'

const Expected = z.record(z.string(), z.record(z.string(), z.union([z.string(), z.array(z.string())])))
const Snapshot = z.object({ values: z.record(z.string(), z.string()), rows: z.array(z.array(z.string())), arrayLength: z.string() })
const Resources = z.array(z.object({ name: z.string(), startTime: z.number(), initiatorType: z.string(), transferSize: z.number(), encodedBodySize: z.number() }))
const counts = [0, 1, 2, 5, 22, 0.5, 1.5]
const scalar = { 'message-brand': 'brand', 'message-greeting': 'welcome', 'message-literal': 'symbols', 'message-workshop': 'workshopTitle', 'message-link': 'linkedWorkshop', 'message-quoted-link': 'quotedWorkshop', 'message-overlay': 'overlay', 'message-slot': 'slot' }
const profileSelectors = ['array-step', 'array-title', 'array-tip-first', 'array-tip-second']
const snapshotProgram = `({ values: Object.fromEntries([...document.querySelectorAll('[data-testid]')].filter(el => !el.closest('[data-testid="count-vectors"]')).map(el => [el.dataset.testid, el.textContent])), rows: [...document.querySelectorAll('[data-testid="count-row"]')].map(row => [...row.querySelectorAll('td')].map(el => el.textContent)), arrayLength: document.querySelector('[data-testid="message-array"]').dataset.length })`
let expected: z.infer<typeof Expected>
let env: NodeJS.ProcessEnv

function ssrText(html: string, id: string): string {
  const match = html.match(new RegExp(`<([a-z][\\w-]*)\\b[^>]*data-testid="${id}"[^>]*>([\\s\\S]*?)<\\/\\1>`))
  assert.ok(match, `Missing SSR selector ${id}`)
  return (match[2] ?? '').replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
}

async function assertPage(browser: ConsumerBrowser, locale: string, countIndex = 2, accountLoaded = false): Promise<void> {
  const page = Snapshot.parse(await browser.evaluate(snapshotProgram))
  const base = expected[locale === 'en-GB' ? 'en' : locale]
  const profile = expected[accountLoaded && locale === 'en' ? 'en' : locale === 'de' ? 'de' : 'pl']
  assert.ok(base && profile)
  for (const [selector, key] of Object.entries(scalar)) expect(page.values[selector], selector).toBe(base[key])
  expect(page.values['message-region']).toBe(locale === 'en-GB' ? 'British region' : base.region)
  expect(page.values['message-fallback']).toBe(profile.profileName)
  expect(page.values['hydrated']).toBe('true')
  expect(page.values['active-locale']).toBe(locale)
  expect(page.values['slot-name']).toBe('Ada')
  expect(page.values['slotplural-name']).toBe('Ada')
  expect(page.values['slot-link']).toBe(base.workshopTitle)
  expect(page.arrayLength).toBe('2')
  for (const [index, selector] of profileSelectors.entries()) expect(page.values[selector]).toBe(z.array(z.string()).parse(profile.steps)[index])
  for (const [index, selector] of ['numeric-key-zero', 'numeric-key-one'].entries()) expect(page.values[selector]).toBe(z.array(z.string()).parse(profile.numericKeys)[index])
  const vectors = ['sheets', 'amount', 'female', 'slotPlural'].map(key => z.array(z.string()).length(7).parse(base[key]))
  expect(page.rows).toEqual(counts.map((_, index) => vectors.map(vector => vector[index])))
  for (const [index, selector] of ['message-plural', 'message-amount', 'message-gender', 'message-slotplural'].entries()) expect(page.values[selector]).toBe(vectors[index]?.[countIndex])
  await writeFile(join(browser.directory, `dom-${locale}-${countIndex}-${accountLoaded}.json`), JSON.stringify(page, null, 2))
}

async function healthy(browser: ConsumerBrowser, name: string): Promise<void> {
  const evidence = await browser.evidence(name)
  expect(z.object({ errors: z.array(z.unknown()) }).parse(evidence.errors).errors).toEqual([])
  const messages = z.object({ messages: z.array(z.object({ type: z.string(), text: z.string() }).passthrough()) }).parse(evidence.console).messages
  expect(messages.filter(message => message.type === 'error' || /hydration.*mismatch/i.test(message.text))).toEqual([])
}

async function resources(browser: ConsumerBrowser) {
  return Resources.parse(await browser.evaluate('performance.getEntriesByType("resource").map(entry => ({ name: entry.name, startTime: entry.startTime, initiatorType: entry.initiatorType, transferSize: entry.transferSize, encodedBodySize: entry.encodedBodySize }))'))
}

async function chunkWith(text: string): Promise<string> {
  const directory = join(nuxtWorkspace, '.output/public/_nuxt')
  const matches: string[] = []
  for (const file of await readdir(directory)) if (file.endsWith('.js') && (await readFile(join(directory, file), 'utf8')).includes(text)) matches.push(file)
  expect(matches).toHaveLength(1)
  assert.ok(matches[0])
  return `/_nuxt/${matches[0]}`
}

beforeAll(async () => {
  await currentNuxtConsumer()
  env = await consumerEnvironment(nuxtWorkspace)
  const graph = await runProcess(process.execPath, [join(nuxtWorkspace, 'graph-probe.mjs')], { cwd: nuxtWorkspace, env })
  expect(graph.code, graph.stderr).toBe(0)
  expected = z.object({ expectedByLocale: Expected }).parse(JSON.parse(graph.stdout)).expectedByLocale
  await rm(join(nuxtWorkspace, 'i18n/locales'), { recursive: true, force: true })
  await rm(join(nuxtWorkspace, '.lexaflow-lock.json'), { force: true })
  for (const args of [['--locales', 'en,pl'], ['--locales', 'en-GB', '--keys', 'region.message']]) {
    const result = await runProcess(join(nuxtWorkspace, 'node_modules/.bin/lexaflow'), ['translate', '--mode', 'missing', ...args, '--json', '--non-interactive'], { cwd: nuxtWorkspace, env })
    expect(result.code, result.stderr).toBe(0)
  }
  const built = await runProcess(join(nuxtWorkspace, 'node_modules/.bin/nuxt'), ['build'], { cwd: nuxtWorkspace, env, timeoutMs: 240_000, maxOutputBytes: 8_000_000 })
  await writeFile(join(nuxtWorkspace, 'browser-build.log'), built.stdout + built.stderr)
  expect(built.code, built.stdout + built.stderr).toBe(0)
}, 300_000)

describe('packed browser and real Nuxt dev watch', () => {
  it('contains recursive links in separate bounded children for both actual runtime profiles', async () => {
    const probe = join(nuxtWorkspace, '.cases/cycle-probe.mjs')
    await mkdir(join(probe, '..'), { recursive: true })
    await cp(join(consumersRoot, 'helpers/cycle-probe.mjs'), probe)
    const Cycle = z.object({ versions: z.object({ vue: z.string(), runtime: z.string(), compiler: z.string() }), syntaxErrors: z.array(z.number()), rendered: z.string().nullable(), errorName: z.string().nullable(), warnings: z.array(z.string()) })
    const profiles = [
      { packageFile: join(nuxtWorkspace, 'package.json'), cwd: nuxtWorkspace, env, versions: { vue: '3.5.40', runtime: '11.1.11', compiler: '11.1.11' } },
      { packageFile: join(repositoryRoot, 'packages/lexaflow-library/package.json'), cwd: repositoryRoot, env: { PATH: process.env.PATH, NO_COLOR: '1', NODE_OPTIONS: `--import=${join(repositoryRoot, 'tests/setup/offline.mjs')}` }, versions: { vue: '3.5.45', runtime: '11.4.23', compiler: '11.4.23' } },
    ]
    const outcomes = []
    for (const profile of profiles) {
      const result = await runProcess(process.execPath, [probe, profile.packageFile], { cwd: profile.cwd, env: profile.env, timeoutMs: 5000 })
      expect(result.code, result.stdout + result.stderr).toBe(0)
      const line = result.stdout.split('\n').find(value => value.startsWith('CYCLE_RESULT='))
      assert.ok(line)
      const outcome = Cycle.parse(JSON.parse(line.slice('CYCLE_RESULT='.length)))
      expect(outcome.versions).toEqual(profile.versions)
      expect(outcome.syntaxErrors).toEqual([])
      expect(outcome.errorName).toBe('RangeError')
      expect(outcome.rendered).toBeNull()
      outcomes.push(outcome)
    }
    await writeFile(join(nuxtWorkspace, 'cycle-profiles.json'), JSON.stringify(outcomes, null, 2))
  })

  it('hydrates exact SSR, reacts to every count/locale, and fetches new lazy resources', async () => {
    const browser = await ConsumerBrowser.create()
    await withServiceCleanup(async () => {
      const server = await startNuxtSSR()
      const account = await chunkWith('Display name')
      const html = await (await fetch(server.url)).text()
      expect(ssrText(html, 'hydrated')).toBe('false')
      await browser.open(server.url)
      await assertPage(browser, 'de')
      const initial = Snapshot.parse(await browser.evaluate(snapshotProgram))
      for (const selector of [...Object.keys(scalar), 'message-region', 'message-fallback', ...profileSelectors, 'message-plural', 'message-amount', 'message-gender', 'message-slotplural']) expect(initial.values[selector]).toBe(ssrText(html, selector))
      const before = await resources(browser)
      const britishResource = (entry: z.infer<typeof Resources>[number]) => /\/_i18n\/[^/]+\/en-GB\/messages\.json$/.test(new URL(entry.name).pathname)
      expect(before.filter(britishResource)).toEqual([])
      const prefetchedAccount = before.filter(entry => new URL(entry.name).pathname === account)
      expect(prefetchedAccount).toHaveLength(1)
      await writeFile(join(browser.directory, 'initial-resources.json'), JSON.stringify(before, null, 2))
      const german = before.find(entry => /\/_i18n\/[^/]+\/de\/messages\.json$/.test(new URL(entry.name).pathname))
      assert.ok(german, 'Expected the actual merged locale-resource endpoint')
      const composedResponse = await fetch(german.name.replace('/de/messages.json', '/en/messages.json'))
      expect(composedResponse.status).toBe(200)
      const composed = z.record(z.string(), z.record(z.string(), z.unknown())).parse(await composedResponse.json())
      const common = z.record(z.string(), z.unknown()).parse(JSON.parse(await readFile(join(nuxtWorkspace, 'i18n/locales/en/common.json'), 'utf8')))
      const workshop = z.record(z.string(), z.unknown()).parse(JSON.parse(await readFile(join(nuxtWorkspace, 'i18n/locales/en/workshop.json'), 'utf8')))
      expect(common['overlay.message']).toBe('Common layer')
      expect(workshop['overlay.message']).toBe('Workshop layer')
      expect(composed.en).toEqual({ ...common, ...workshop })
      expect(composed.en?.['overlay.message']).toBe('Workshop layer')
      expect(composed.en?.['profile.form.name']).toBeUndefined()
      await writeFile(join(browser.directory, 'ordered-locale-resource.json'), JSON.stringify(composed, null, 2))
      for (const locale of ['en-GB', 'en', 'pl', 'de']) {
        await browser.command(['select', '[data-testid="locale-select"]', locale])
        await browser.waitText('active-locale', locale)
        for (const [index, count] of counts.entries()) {
          await browser.command(['fill', '[data-testid="count-input"]', String(count)])
          const base = expected[locale === 'en-GB' ? 'en' : locale]
          assert.ok(base)
          await browser.waitText('message-plural', z.array(z.string()).parse(base.sheets)[index] ?? '')
          await assertPage(browser, locale, index)
        }
      }
      const after = await resources(browser)
      expect(after.filter(britishResource)).toHaveLength(1)
      await writeFile(join(browser.directory, 'switched-resources.json'), JSON.stringify(after, null, 2))
      expect(after.filter(entry => new URL(entry.name).pathname === account)).toHaveLength(prefetchedAccount.length)
      await browser.command(['select', '[data-testid="locale-select"]', 'en'])
      await browser.waitText('active-locale', 'en')
      await browser.waitText('message-fallback', 'Nazwa wyświetlana')
      const activationAt = Date.now()
      await browser.command(['click', '[data-testid="load-account"]'])
      await browser.waitText('account-loaded', 'true')
      await browser.waitText('message-fallback', 'Display name')
      await assertPage(browser, 'en', 6, true)
      const accountResources = (await resources(browser)).filter(entry => new URL(entry.name).pathname === account)
      expect(accountResources).toHaveLength(prefetchedAccount.length + 1)
      const observed = z.object({ requests: z.array(z.object({ url: z.string(), resourceType: z.string(), headers: z.record(z.string(), z.string()), timestamp: z.number() }).passthrough()) }).parse(await browser.command(['network', 'requests']))
      const accountRequests = observed.requests.filter(request => new URL(request.url).pathname === account)
      expect(accountRequests).toHaveLength(2)
      expect(accountRequests[0]?.resourceType).toBe('Other')
      expect(Object.entries(accountRequests[0]?.headers ?? {}).find(([key]) => key.toLowerCase() === 'sec-purpose')?.[1]).toBe('prefetch')
      expect(accountRequests[1]?.resourceType).toBe('Script')
      expect(accountRequests[1]?.timestamp).toBeGreaterThanOrEqual(activationAt)
      await writeFile(join(browser.directory, 'account-activation.json'), JSON.stringify({ activationAt, requests: accountRequests, resources: accountResources }, null, 2))
      await healthy(browser, 'production')
    }, [() => browser.close(), () => stopNuxtSSR()], 'SSR test and cleanup failed')
  }, 300_000)

  it('keeps default dev provider-free and regenerates rendered output only after opt-in source edits', async () => {
    const configPath = join(nuxtWorkspace, 'nuxt.config.ts')
    const adapterPath = join(nuxtWorkspace, 'fixture-data.mjs')
    const sourcePath = join(nuxtWorkspace, 'i18n/source/common.de.json5')
    const originals = await Promise.all([configPath, adapterPath, sourcePath].map(file => readFile(file, 'utf8')))
    const [config, adapter, source] = originals
    assert.ok(config && adapter && source)
    const logPath = join(nuxtWorkspace, 'watch-provider.jsonl')
    await rm(logPath, { force: true })
    const holdPath = join(nuxtWorkspace, 'watch-hold')
    await rm(holdPath, { force: true })
    const recording = `${adapter}
import { appendFileSync, existsSync } from 'node:fs'
const originalStatus = fixtureAdapter.checkStatus
const originalBatch = fixtureAdapter.translateBatch
const record = event => appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({event,cwd:process.cwd(),pid:process.pid,at:Date.now()})+'\\n')
fixtureAdapter.checkStatus = async (...args) => { record('status'); return await originalStatus(...args) }
fixtureAdapter.translateBatch = async request => {
  record('batch')
  if (existsSync(${JSON.stringify(holdPath)})) {
    record('held')
    assert.ok(request.signal)
    return await new Promise((_resolve, reject) => {
      const abort = () => { record('aborted'); reject(request.signal.reason) }
      if (request.signal.aborted) abort()
      else request.signal.addEventListener('abort', abort, { once: true })
    })
  }
  const result = await originalBatch({...request,texts:request.texts.map(text=>({...text,value:text.value.replaceAll('Guten Tag ', 'Hallo ')}))})
  return {...result,translations:result.translations.map(text=>({...text,translatedValue:text.translatedValue.replaceAll('Hello ', 'Good day ')}))}
}
`

    const cwd = process.cwd()
    const beforeOutput = await readFile(join(nuxtWorkspace, 'i18n/locales/en/common.json'), 'utf8')
    const beforeLock = await readFile(join(nuxtWorkspace, '.lexaflow-lock.json'), 'utf8')
    const providerEvents = async () => {
      try { return (await readFile(logPath, 'utf8')).trim().split('\n').filter(Boolean).map(line => z.object({ event: z.string(), cwd: z.string(), pid: z.number().int().positive(), at: z.number() }).parse(JSON.parse(line))) }
      catch (error) { if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return []; throw error }
    }
    const localeDirectory = join(nuxtWorkspace, 'i18n/locales')
    const localeBackup = new Map<string, Buffer>()
    for (const entry of await readdir(localeDirectory, { recursive: true, withFileTypes: true })) if (entry.isFile()) {
      const file = join(entry.parentPath, entry.name)
      localeBackup.set(file, await readFile(file))
    }
    await writeFile(adapterPath, recording)
    await withServiceCleanup(async () => {
      const browser = await ConsumerBrowser.create()
      await withServiceCleanup(async () => {
        await startNuxtDev()
        await browser.open('http://127.0.0.1:49171/?locale=en')
        await assertPage(browser, 'en')
        expect(await providerEvents()).toEqual([])
        expect(await readFile(join(nuxtWorkspace, 'i18n/locales/en/common.json'), 'utf8')).toBe(beforeOutput)
        expect(await readFile(join(nuxtWorkspace, '.lexaflow-lock.json'), 'utf8')).toBe(beforeLock)
        await healthy(browser, 'dev-default')
      }, [() => browser.close(), () => stopNuxtDev()], 'Default dev test and cleanup failed')
      const closeDirectory = join(nuxtWorkspace, '.cases/nuxt-close')
      await rm(closeDirectory, { recursive: true, force: true })
      await mkdir(closeDirectory, { recursive: true })
      await cp(join(consumersRoot, 'helpers/nuxt-close-control.mjs'), join(nuxtWorkspace, '.cases/nuxt-close-control.mjs'))
      const optedConfig = config.replace('  lexaflow,', '  lexaflow: { ...lexaflow, watchOnDev: true },').replace('  modules: [', '  modules: [closeControl, ')
      await writeFile(configPath, `${optedConfig}\nimport closeControl from './.cases/nuxt-close-control.mjs'\n`)
      const watching = await ConsumerBrowser.create()
      let devStopped = false
      await withServiceCleanup(async () => {
        await startNuxtDev()
        await watching.open('http://127.0.0.1:49171/?locale=en')
        expect(await providerEvents()).toEqual([])
        await writeFile(sourcePath, source.replace('Hallo {{name}}, willkommen', 'Guten Tag {{name}}, willkommen'))
        await poll(async () => (await readFile(join(nuxtWorkspace, 'i18n/locales/en/common.json'), 'utf8')).includes('Good day ') ? true : undefined, 'installed watch committed changed output')
        await watching.waitText('message-greeting', 'Good day Ada, welcome to Ada.')
        await poll(async () => /Translated \d+, skipped \d+, failed \d+/.test(await nuxtDevLogs()) ? true : undefined, 'actual Nuxt watch completed cycle')
        const events = await providerEvents()
        expect(events.some(event => event.event === 'batch')).toBe(true)
        expect(events.every(event => event.cwd === nuxtWorkspace)).toBe(true)
        expect(process.cwd()).toBe(cwd)
        await healthy(watching, 'dev-watch')
        const targetBytes = new Map<string, Buffer>()
        for (const entry of await readdir(localeDirectory, { recursive: true, withFileTypes: true })) if (entry.isFile()) {
          const file = join(entry.parentPath, entry.name)
          if (file.startsWith(join(localeDirectory, 'de') + '/')) continue
          targetBytes.set(file, await readFile(file))
        }
        const GroupState = z.object({ groups: z.record(z.string(), z.unknown()) })
        const groupsBefore = GroupState.parse(JSON.parse(await readFile(join(nuxtWorkspace, '.lexaflow-lock.json'), 'utf8'))).groups
        const batchesBefore = events.filter(event => event.event === 'batch').length
        await writeFile(holdPath, 'hold next request')
        await writeFile(sourcePath, source.replace('Hallo {{name}}, willkommen', 'Guten Morgen {{name}}, willkommen'))
        await poll(async () => (await providerEvents()).some(event => event.event === 'held') ? true : undefined, 'actual Nuxt watch provider admission before close')
        expect((await providerEvents()).filter(event => event.event === 'batch')).toHaveLength(batchesBefore + 1)
        const closeStartedAt = Date.now()
        await writeFile(join(closeDirectory, 'request'), 'await actual Nuxt.close')
        const publicClose = await poll(async () => {
          try { return z.object({ state: z.literal('closed'), pid: z.number().int().positive(), startedAt: z.number(), closedAt: z.number() }).parse(JSON.parse(await readFile(join(closeDirectory, 'completed.json'), 'utf8'))) }
          catch (error) { if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined; throw error }
        }, 'actual public Nuxt.close completion while provider request is held', 10_000)
        expect(publicClose.startedAt).toBeGreaterThanOrEqual(closeStartedAt)
        expect(publicClose.closedAt).toBeGreaterThanOrEqual(publicClose.startedAt)
        expect(publicClose.closedAt - closeStartedAt).toBeLessThan(10_000)
        const gracefulEvents = await providerEvents()
        expect(gracefulEvents.filter(event => event.event === 'aborted')).toHaveLength(1)
        expect(gracefulEvents.filter(event => event.event === 'batch')).toHaveLength(batchesBefore + 1)
        const serviceStopStartedAt = Date.now()
        await stopNuxtDev()
        devStopped = true
        const closedAt = Date.now()
        const stoppedEvents = await providerEvents()
        const aborted = stoppedEvents.filter(event => event.event === 'aborted')
        expect(aborted).toHaveLength(1)
        expect(aborted[0]?.at).toBeGreaterThanOrEqual(closeStartedAt)
        expect(aborted[0]?.at).toBeLessThanOrEqual(publicClose.closedAt)
        expect(stoppedEvents.filter(event => event.event === 'batch')).toHaveLength(batchesBefore + 1)
        const providerPids = [...new Set(stoppedEvents.map(event => event.pid))]
        expect(providerPids.length).toBeGreaterThan(0)
        for (const pid of providerPids) expect(alive(pid), `Nuxt provider process ${pid} exited`).toBe(false)
        for (const [file, bytes] of targetBytes) expect(await readFile(file), file).toEqual(bytes)
        expect(GroupState.parse(JSON.parse(await readFile(join(nuxtWorkspace, '.lexaflow-lock.json'), 'utf8'))).groups).toEqual(groupsBefore)
        const inspection = await runProcess(join(nuxtWorkspace, 'node_modules/.bin/lexaflow'), ['recover', '--dry-run', '--json'], { cwd: nuxtWorkspace, env })
        expect(inspection.code, inspection.stderr).toBe(0)
        expect(JSON.parse(inspection.stdout)).toMatchObject({ pending: true, providerCost: 'unknown' })
        await watching.evidence('dev-held-close')
        await writeFile(join(watching.directory, 'watch-events.json'), JSON.stringify({ publicClose, events: stoppedEvents, providerPids, providerProcessesExited: true, closeStartedAt, serviceStopStartedAt, closedAt, targetFilesPreserved: [...targetBytes.keys()], groupsPreserved: true }, null, 2))
      }, [() => watching.close(), async () => { if (!devStopped) await stopNuxtDev() }], 'Opted-in dev test and cleanup failed')
    }, [async () => {
      // The held recording adapter made no paid requests. Settle its receipt before reusing the fixture.
      const recovery = await runProcess(join(nuxtWorkspace, 'node_modules/.bin/lexaflow'), ['recover', '--acknowledge-provider-cost', '--json'], { cwd: nuxtWorkspace, env })
      expect(recovery.code, recovery.stderr).toBe(0)
      for (const [index, file] of [configPath, adapterPath, sourcePath].entries()) await writeFile(file, originals[index] ?? '')
      await rm(localeDirectory, { recursive: true })
      for (const [file, content] of localeBackup) { await mkdir(join(file, '..'), { recursive: true }); await writeFile(file, content) }
      await writeFile(join(nuxtWorkspace, '.lexaflow-lock.json'), beforeLock)
      await rm(holdPath, { force: true })
    }], 'Dev test and fixture restoration failed')
  }, 300_000)
})
