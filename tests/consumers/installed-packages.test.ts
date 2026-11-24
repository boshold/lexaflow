import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'vite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { assertInstalledProduct, consumerNames, currentConsumers, externalGraphHash, hash, prepareLock, type SetupEvidence } from './helpers/packages.ts'
import { inside } from './helpers/network.ts'
import { consumerEnvironment, consumersRoot, repositoryRoot, runProcess, workRoot, type ProcessResult } from './helpers/process.ts'

const PackageIdentitySchema = z.object({ name: z.string(), version: z.string(), directory: z.string(), entry: z.string(), engines: z.object({ node: z.string() }) })
const IdentitySchema = z.object({ node: z.string(), direct: z.record(z.string(), PackageIdentitySchema), edges: z.array(PackageIdentitySchema.extend({ from: z.string() })), peers: z.record(z.string(), z.string().nullable()) })
const ObjectSchema = z.record(z.string(), z.unknown())
const evidence: Record<string, unknown> = { executionNode: process.version, cases: {} }
let setup: SetupEvidence
const projects: string[] = []

async function invoke(workspace: string, args: string[], cwd = workspace): Promise<ProcessResult> {
  return await runProcess(process.execPath, args, { cwd, env: await consumerEnvironment(workspace) })
}
async function project(workspace: string, name: string): Promise<string> {
  await mkdir(join(workspace, 'projects'), { recursive: true })
  const path = await mkdtemp(join(workspace, 'projects', `${name}-`))
  projects.push(path)
  return path
}
function output(result: ProcessResult): unknown {
  expect(result.code, result.stderr || result.stdout).toBe(0)
  return JSON.parse(result.stdout.trim())
}

beforeAll(async () => {
  setup = await currentConsumers()
  evidence.setup = setup
  for (const name of consumerNames) {
    const workspace = join(workRoot, name)
    const result = IdentitySchema.parse(output(await invoke(workspace, [join(workspace, 'programs/identity.mjs')])))
    expect(result.node).toBe(process.version)
    for (const [packageName, identity] of Object.entries(result.direct)) {
      const artifact = setup.artifacts.find(item => item.name === packageName)
      expect(artifact).toBeDefined()
      if (artifact === undefined) throw new Error('Missing product artifact')
      await assertInstalledProduct(identity.directory, artifact, workspace)
      expect(identity.engines.node).toBe('^22.22.0 || ^24.11.0 || >=26.0.0')
    }
    for (const edge of result.edges) {
      expect(edge.directory).toBe(result.direct['@bosdev/lexaflow-library']?.directory)
      expect(inside(workspace, edge.directory)).toBe(true)
    }
    evidence[`identity-${name}`] = result
    if (name === 'api') expect(Object.values(result.peers)).toEqual([null, null])
    else for (const path of Object.values(result.peers)) { expect(path).not.toBeNull(); if (path !== null) expect(inside(workspace, path)).toBe(true) }
  }
})
afterAll(async () => {
  await writeFile(join(workRoot, 'execution-evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`)
  for (const path of projects) await rm(path, { recursive: true, force: true })
})

describe('current installed package contracts', () => {
  it('refreshes only local artifact integrities without resolving external packages', async () => {
    for (const name of consumerNames) {
      const baseline = await readFile(join(consumersRoot, 'fixtures', name, 'pnpm-lock.yaml'), 'utf8')
      const prepared = prepareLock(baseline, setup.artifacts.map(artifact => ({ ...artifact, integrity: `sha512-${'A'.repeat(86)}==` })))
      expect(externalGraphHash(prepared)).toBe(externalGraphHash(baseline))
    }
  })

  it.each(['esm', 'cjs'])('invokes installed %s engine, grouped output and plural APIs', async format => {
    const workspace = join(workRoot, 'api')
    const cwd = await project(workspace, `engine-${format}`)
    const result = ObjectSchema.parse(output(await invoke(workspace, [join(workspace, 'programs/engine.mjs'), format], cwd)))
    expect(result).toMatchObject({ format, translated: 3, pending: 0, lockVersion: 8, calls: 1 })
    evidence[`engine-${format}`] = result
  })

  it.each([['esm', 'claude-code'], ['cjs', 'claude-code'], ['esm', 'codex'], ['cjs', 'codex']])('loads selected %s %s SDK from the installed stub graph', async (format, provider) => {
    const workspace = join(workRoot, 'subscriptions')
    const cwd = await project(workspace, `subscription-${format}-${provider}`)
    const result = ObjectSchema.parse(output(await invoke(workspace, [join(workspace, 'programs/subscription.mjs'), format, provider], cwd)))
    expect(result).toMatchObject({ format, provider, translated: 1, requests: 1, lockVersion: 8 })
    evidence[`subscription-${format}-${provider}`] = result
  })

  it.each([['esm', 'claude-code'], ['cjs', 'claude-code'], ['esm', 'codex'], ['cjs', 'codex']])('keeps %s API-only imports offline and reports missing %s only when selected', async (format, provider) => {
    const workspace = join(workRoot, 'api')
    const cwd = await project(workspace, `missing-${format}-${provider}`)
    const result = ObjectSchema.parse(output(await invoke(workspace, [join(workspace, 'programs/missing-peer.mjs'), format, provider], cwd)))
    expect(result).toMatchObject({ format, provider, code: 'AI_SDK_MISSING', missingPeer: true })
    evidence[`missing-${format}-${provider}`] = result
  })

  it.each([['esm', 'cjs', 'claude-code'], ['cjs', 'esm', 'claude-code'], ['esm', 'cjs', 'codex'], ['cjs', 'esm', 'codex']])('retains missing %s engine/%s adapter/%s diagnostics across public formats', async (engineFormat, adapterFormat, provider) => {
    const workspace = join(workRoot, 'api')
    const cwd = await project(workspace, `mixed-${engineFormat}-${adapterFormat}-${provider}`)
    const result = ObjectSchema.parse(output(await invoke(workspace, [join(workspace, 'programs/mixed-provider.mjs'), engineFormat, adapterFormat, provider], cwd)))
    expect(result).toMatchObject({ engineFormat, adapterFormat, provider, translateCode: 'AI_SDK_MISSING', reviewCode: 'AI_SDK_MISSING', requests: 0, reviewRequests: 0, missingPeer: true })
    evidence[`mixed-${engineFormat}-${adapterFormat}-${provider}`] = result
  })

  it('prints installed CLI help and version without resolving the translation engine', async () => {
    const workspace = join(workRoot, 'api')
    const cwd = await project(workspace, 'cli-startup')
    const guard = join(cwd, 'guard.mjs')
    await writeFile(guard, `import { registerHooks } from 'node:module'
      registerHooks({ resolve(name, context, next) {
        if (name === '@bosdev/lexaflow-library' || name.startsWith('@ai-sdk/')) throw new Error('CLI discovery loaded ' + name)
        return next(name, context)
      } })
    `)
    const binary = join(workspace, 'node_modules/@bosdev/lexaflow/dist/bin/lexaflow.js')
    const run = (args: string[]) => invoke(workspace, ['--import', guard, binary, ...args], cwd)
    const version = setup.artifacts.find(item => item.name === '@bosdev/lexaflow')?.version
    expect(output(await run(['--version', '--json']))).toEqual({ version })
    expect(output(await run(['review', '--json', '--help']))).toMatchObject({ help: expect.stringContaining('--checks') })
    const help = await run(['--help'])
    expect(help.code, help.stderr).toBe(0)
    expect(help.stdout).toContain('Get started:')
  })

  it('runs the installed CLI binary with offline reads, missing-only translation and one JSON result', async () => {
    const workspace = join(workRoot, 'api')
    const cwd = await project(workspace, 'cli')
    await writeFile(join(cwd, 'source.json'), '{"greeting":"Hello friend"}\n')
    await writeFile(join(cwd, 'lexaflow.config.mjs'), `export default {
      sourceLocale: 'en', targetLocales: ['de'], sourceFiles: ['source.json'], outputDir: 'out', outputFormat: 'vue-i18n', lockFile: 'state.lock',
      adapter: {name:'installed-fake',validateConfig(){},async checkStatus(){return{available:true}},async translateBatch(request){return{translations:request.texts.map(text=>({id:text.id,translatedValue:'Hallo Freund'}))}}},
    }\n`)
    const binary = join(workspace, 'node_modules/.bin/lexaflow')
    const run = async (args: string[]) => await runProcess(binary, args, { cwd, env: await consumerEnvironment(workspace) })
    const help = await run(['--help'])
    expect(help.code).toBe(0); expect(help.stdout).toContain('translate')
    const validate = await run(['validate', '--json']); expect(ObjectSchema.parse(output(validate))).toMatchObject({ isValid: true })
    const status = ObjectSchema.parse(output(await run(['status', '--json']))); expect(status.totalKeys).toBe(1)
    const check = await run(['translate', '--check', '--mode', 'missing', '--json', '--non-interactive'])
    expect(check.code).toBe(3); expect(ObjectSchema.parse(JSON.parse(check.stdout))).toMatchObject({ translated: 0, pending: 1 })
    const translated = ObjectSchema.parse(output(await run(['translate', '--mode', 'missing', '--json', '--non-interactive'])))
    expect(translated).toMatchObject({ translated: 1, pending: 0, failed: 0 })
    const outputBytes = await readFile(join(cwd, 'out/de.json'), 'utf8')
    expect(JSON.parse(outputBytes)).toEqual({ greeting: 'Hallo Freund' })
    const lockBytes = await readFile(join(cwd, 'state.lock'), 'utf8')
    expect(ObjectSchema.parse(JSON.parse(lockBytes)).version).toBe(8)
    expect(ObjectSchema.parse(output(await run(['translate', '--mode', 'missing', '--json', '--non-interactive'])))).toMatchObject({ translated: 0, pending: 0 })
    expect(await readFile(join(cwd, 'state.lock'), 'utf8')).toBe(lockBytes)
    evidence.cli = { binary: relative(repositoryRoot, binary), translated, outputHash: hash(outputBytes), lockHash: hash(lockBytes), checkExit: check.code }
  })

  it.each(['claude-code', 'codex'])('reports explicit missing %s through the installed CLI without requests', async provider => {
    const workspace = join(workRoot, 'api')
    const cwd = await project(workspace, `cli-missing-${provider}`)
    await writeFile(join(cwd, 'source.json'), '{"greeting":"Hello friend"}\n')
    await writeFile(join(cwd, 'lexaflow.config.mjs'), `export default ${JSON.stringify({ sourceLocale: 'en', targetLocales: ['de'], sourceFiles: ['source.json'], outputDir: 'out', outputFormat: 'vue-i18n', adapter: 'ai', ai: { provider, review: false } })}\n`)
    const result = await runProcess(join(workspace, 'node_modules/.bin/lexaflow'), ['translate', '--mode', 'missing', '--json', '--non-interactive'], { cwd, env: await consumerEnvironment(workspace) })
    expect(result.code).toBe(1)
    const report = z.object({ translated: z.number(), pending: z.number(), failed: z.number(), diagnostics: z.array(z.object({ code: z.string() })), usage: z.object({ total: z.object({ requests: z.number() }) }) }).parse(JSON.parse(result.stdout))
    expect(report).toMatchObject({ translated: 0, pending: 1, failed: 1, usage: { total: { requests: 0 } } })
    expect(report.diagnostics).toContainEqual(expect.objectContaining({ code: 'AI_SDK_MISSING' }))
    evidence[`cli-missing-${provider}`] = report
  })

  it.each(['claude-code', 'codex'])('retains missing %s diagnostics through installed ESM CLI and CJS config adapter', async provider => {
    const workspace = join(workRoot, 'api')
    const cwd = await project(workspace, `cli-cjs-${provider}`)
    await writeFile(join(cwd, 'source.json'), '{"greeting":"Hello friend"}\n')
    const config = { sourceLocale: 'en', targetLocales: ['de'], sourceFiles: ['source.json'], outputDir: 'out', outputFormat: 'vue-i18n', adapter: 'ai', ai: { provider, review: false } }
    await writeFile(join(cwd, 'lexaflow.config.cjs'), `const library = require('@bosdev/lexaflow-library'); const config = library.LexaflowConfigSchema.parse(${JSON.stringify(config)}); module.exports = { ...config, adapter: library.resolveAdapter('ai', config) };\n`)
    const binary = join(workspace, 'node_modules/.bin/lexaflow')
    const env = await consumerEnvironment(workspace)
    const check = await runProcess(binary, ['translate', '--check', '--mode', 'missing', '--json', '--non-interactive'], { cwd, env })
    expect(check.code).toBe(3)
    expect(ObjectSchema.parse(JSON.parse(check.stdout))).toMatchObject({ translated: 0, pending: 1, failed: 0 })
    await expect(readFile(join(cwd, '.lexaflow-lock.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    const result = await runProcess(binary, ['translate', '--mode', 'missing', '--json', '--non-interactive'], { cwd, env })
    expect(result.code).toBe(1)
    const report = z.object({ translated: z.number(), pending: z.number(), failed: z.number(), diagnostics: z.array(z.object({ code: z.string(), message: z.string() })), usage: z.object({ total: z.object({ requests: z.number() }) }) }).parse(JSON.parse(result.stdout))
    expect(report).toMatchObject({ translated: 0, pending: 1, failed: 1, usage: { total: { requests: 0 } } })
    expect(report.diagnostics).toContainEqual(expect.objectContaining({ code: 'AI_SDK_MISSING', message: 'AI_SDK_MISSING: Install the optional SDK for the selected subscription provider.' }))
    await expect(readFile(join(cwd, 'out/de.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    evidence[`cli-cjs-${provider}`] = report
  })

  it('terminates an uncooperative owned consumer process before rejecting timeout', async () => {
    const workspace = join(workRoot, 'api')
    const cwd = await project(workspace, 'process-timeout')
    const pidFile = join(cwd, 'pid')
    const code = "require('node:fs').writeFileSync(process.argv[1], String(process.pid));process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"
    await expect(runProcess(process.execPath, ['--input-type=commonjs', '-e', code, pidFile], { cwd, env: await consumerEnvironment(workspace), timeoutMs: 1_000 })).rejects.toThrow('exceeded')
    const pid = z.coerce.number().int().positive().parse(await readFile(pidFile, 'utf8'))
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
    evidence.timeout = { physicalExit: true, timeoutMs: 1_000 }
  })

  it('checks ESM and CJS consumer declarations without optional SDKs or skipped dependency checks', async () => {
    const workspace = join(workRoot, 'api')
    const config = { compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true, skipLibCheck: false, noEmit: true, types: ['node'], typeRoots: ['./node_modules/@types'] }, include: ['programs/types.mts', 'programs/types.cts'] }
    await writeFile(join(workspace, 'tsconfig.json'), `${JSON.stringify(config, null, 2)}\n`)
    const result = await invoke(workspace, [join(workspace, 'node_modules/typescript/bin/tsc'), '--project', 'tsconfig.json', '--traceResolution'])
    await writeFile(join(workspace, 'type-resolution.log'), result.stdout + result.stderr)
    expect(result.code, result.stdout.slice(-16_000) + result.stderr).toBe(0)
    const resolutions = [...result.stdout.matchAll(/was successfully resolved to '([^']+)'/g)].map(match => match[1]).filter(path => path !== undefined)
    expect(resolutions.some(path => path.endsWith('/lexaflow-library/dist/index.d.ts'))).toBe(true)
    expect(resolutions.some(path => path.endsWith('/lexaflow-library/dist/index.d.cts'))).toBe(true)
    for (const path of resolutions) {
      expect(inside(workspace, path), path).toBe(true)
      expect(path).not.toMatch(/node_modules\/(?:@anthropic-ai\/claude-agent-sdk|@openai\/codex-sdk)\//)
    }
    evidence.types = { compiler: '7.0.2', skipLibCheck: false, traceHash: hash(result.stdout), nodeTypes: '26.6.6' }
  })

  it('bundles and executes only the pure installed browser plural entry', async () => {
    const workspace = join(workRoot, 'api')
    const modules = new Set<string>()
    const browserDirectory = join(await project(workspace, 'browser'), 'dist')
    await build({ root: workspace, configFile: false, logLevel: 'error', plugins: [{ name: 'record-consumer-graph', moduleParsed(info) { modules.add(info.id) } }], build: { outDir: browserDirectory, emptyOutDir: true, minify: false, lib: { entry: join(workspace, 'programs/browser.mjs'), formats: ['es'], fileName: 'plural' } } })
    expect(modules.size).toBeGreaterThan(1)
    for (const module of modules) {
      expect(inside(workspace, module)).toBe(true)
      expect(module).not.toMatch(/(?:adapters|providers|engine|node:|node_modules\/(?:ai|deepl-node)\/)/)
    }
    const bundle = await readFile(join(browserDirectory, 'plural.js'), 'utf8')
    expect(bundle).not.toMatch(/ANTHROPIC_API_KEY|CODEX_HOME|CLAUDE_CONFIG_DIR|node:|process\.|require\(/)
    const rendered = z.object({ default: z.object({ indices: z.record(z.string(), z.array(z.number())) }).passthrough() }).parse(await import(`${pathToFileURL(join(browserDirectory, 'plural.js')).href}?${hash(bundle)}`))
    expect(rendered.default.indices).toEqual({ en: [1, 0, 1, 1, 1, 1, 1], pl: [2, 0, 1, 2, 1, 3, 3], source: [0, 1, 2, 2, 2, 2, 2] })
    evidence.browser = { modules: [...modules].map(module => relative(workspace, module)), hash: hash(bundle), values: rendered.default }
  })

  it('denies hosted sockets and parent-workspace package fallback in child execution', async () => {
    const workspace = join(workRoot, 'api')
    const network = await invoke(workspace, ['--input-type=module', '-e', `try { await fetch('https://translation.invalid') } catch(error) { if(!String(error.cause ?? error).includes('OFFLINE_NETWORK_DENIED')) throw error; console.log('network-denied') }`])
    expect(network.code, network.stderr).toBe(0); expect(network.stdout.trim()).toBe('network-denied')
    const parent = await invoke(workspace, ['--input-type=module', '-e', `try { await import(${JSON.stringify(pathToFileURL(join(repositoryRoot, 'node_modules/vite/dist/node/index.js')).href)}) } catch(error) { if(error.code!=='ERR_MODULE_NOT_FOUND') throw error; console.log('parent-denied') }`])
    expect(parent.code, parent.stderr).toBe(0); expect(parent.stdout.trim()).toBe('parent-denied')
  })
})
