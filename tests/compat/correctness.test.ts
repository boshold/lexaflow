import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { beforeAll, afterAll, describe, expect, it } from 'vitest'
import { lexaflowAdapter } from './adapters/lexaflow.ts'
import { correctnessCorpus, type CorrectnessCase } from './corpus.ts'
import { artifactsRoot, compatRoot, runCorrectnessCase } from './runner.ts'
import { repositoryRoot, runProcess } from '../consumers/helpers/process.ts'
import { z } from 'zod'
import { AdapterEvidenceSchema, BenchmarkFixtureSchema, ScenarioSchema, type BenchmarkResult, type ToolAdapter } from './schemas.ts'

let corpus: CorrectnessCase[]
const results: BenchmarkResult[] = []
beforeAll(async () => {
  corpus = await correctnessCorpus()
  const manifest = z.object({ cases: z.array(z.object({ fixtureId: z.string() })) }).parse(JSON.parse(await readFile(join(compatRoot, 'fixtures/manifest.json'), 'utf8')))
  for (const fixture of manifest.cases) expect(corpus.some(test => test.fixture.fixtureId.split('-')[0] === fixture.fixtureId.split('-')[0]), `Missing disposition for ${fixture.fixtureId}`).toBe(true)
  await mkdir(artifactsRoot, { recursive: true })
})
afterAll(async () => {
  await writeFile(join(artifactsRoot, 'results.json'), `${JSON.stringify({ corpus: 'moonbeam-workshop-v2', hostedCalls: 0, results }, null, 2)}\n`)
})

describe('installed correctness', () => {
  it.each(['sdk-injection', 'installed-cli'] as const)('%s records real public surfaces and explicit unsupported/failure outcomes', async boundary => {
    for (const test of corpus) {
      const result = await runCorrectnessCase(lexaflowAdapter, test, boundary)
      results.push(result)
      expect(result.qualityScores).toBeNull()
      expect(result.inputTokens).toBeNull()
      const id = test.fixture.fixtureId
      const unsupported = test.fixture.compatibility === 'unsupported' || (boundary === 'installed-cli' && test.scenario.fault === 'abort')
      expect(result.outcome, `${id}: ${JSON.stringify(result)}`).toBe(unsupported ? 'unsupported' : 'pass')
      if (id === 'C11-raw-syntax-refusal') {
        const retained = z.object({ evidence: AdapterEvidenceSchema, before: z.record(z.string(), z.string()), after: z.record(z.string(), z.string()) })
          .parse(JSON.parse(await readFile(join(repositoryRoot, result.artifacts[0] ?? ''), 'utf8')))
        expect(retained.evidence).toMatchObject({ requests: 0, status: 'refused', output: {}, exitCode: 1 })
        expect(retained.after['output/en.json']).toBe(retained.before['output/en.json'])
        expect(retained.after['output/de.json']).toBeUndefined()
        expect(retained.after['.lexaflow-lock.json']).toBeUndefined()
      }
      if (id === 'C13-incremental-human-preservation' && boundary === 'installed-cli') {
        const retained = z.object({ evidence: AdapterEvidenceSchema }).parse(JSON.parse(await readFile(join(repositoryRoot, result.artifacts[0] ?? ''), 'utf8')))
        expect(retained.evidence).toMatchObject({ status: 'refused', exitCode: 1, report: { report: { translated: 1, protected: 1, failed: 0 } } })
      }
      if (result.outcome === 'unsupported') { expect(result.structuralPass).toBeNull(); expect(result.runtimePass).toBeNull(); expect(result.reason).toBeTruthy() }
      for (const artifact of result.artifacts) expect(await readFile(join(repositoryRoot, artifact), 'utf8')).toContain('writeDiffs')
    }
  }, 180_000)

  it('reruns the installed product deterministically, retaining only permitted duration/artifact differences', async () => {
    for (const boundary of ['sdk-injection', 'installed-cli'] as const) {
      const test = corpus[0]
      if (test === undefined) throw new Error('Missing corpus')
      const previous = results.find(result => result.tool === lexaflowAdapter.tool && result.fixtureId === test.fixture.fixtureId && result.artifacts.some(path => path.includes(boundary)))
      const next = await runCorrectnessCase(lexaflowAdapter, test, boundary, 'run-2')
      expect({ ...next, durationMs: 0, artifacts: [] }).toEqual({ ...previous, durationMs: 0, artifacts: [] })
    }
  })

  it('renders valid raw source through the installed SDK and CLI without provider dispatch', async () => {
    const source = {
      product: { $raw: true, $value: 'Paper' },
      greeting: { $raw: true, $value: 'Hello {name} @.upper:product' },
      literal: { $raw: true, $value: "{'{'}x{'}'} {'@'} {'|'}" },
      listed: { $raw: true, $value: '{0} and {0}' },
      plural: { $raw: true, $one: 'One {count} paper', $other: '{count} papers' },
      members: { $raw: true, $male: 'M {name}', $female: 'F {name}' },
    }
    const test: CorrectnessCase = {
      fixture: BenchmarkFixtureSchema.parse({ fixtureId: 'C11-valid-raw', category: 'runtime', sourceLocale: 'de', targetLocale: 'en', compatibility: 'adapter', liveCallsAllowed: false, expectedRuntimeCases: [
        { api: 't', key: 'greeting', arguments: { name: 'Ada' }, expected: 'Hello Ada PAPER' },
        { api: 't', key: 'literal', arguments: {}, expected: '{x} @ |' },
        { api: 't', key: 'listed', arguments: { 0: 'Ada' }, expected: 'Ada and Ada' },
        { api: 't', key: 'plural', arguments: { count: 1 }, count: 1, expected: 'One 1 paper' },
        { api: 't', key: 'plural', arguments: { count: 5 }, count: 5, expected: '5 papers' },
        { api: 't', key: 'members.male', arguments: { name: 'Ada' }, expected: 'M Ada' },
        { api: 't', key: 'members.female', arguments: { name: 'Ada' }, expected: 'F Ada' },
      ] }),
      scenario: ScenarioSchema.parse({ source, initialTarget: null, mode: 'incremental', humanEdits: 'preserve', fault: 'none' }),
      expectedOutput: { product: 'Paper', greeting: 'Hello {name} @.upper:product', literal: "{'{'}x{'}'} {'@'} {'|'}", listed: '{0} and {0}', plural: 'One {count} paper | {count} papers', members: { male: 'M {name}', female: 'F {name}' } },
      expectedStatus: 'completed', corpusFiles: [],
    }
    for (const boundary of ['sdk-injection', 'installed-cli'] as const) {
      const result = await runCorrectnessCase(lexaflowAdapter, test, boundary, 'raw-regression')
      expect(result.outcome, JSON.stringify(result)).toBe('pass')
      expect(result.runtimePass).toBe(true)
      const retained = z.object({ evidence: AdapterEvidenceSchema }).parse(JSON.parse(await readFile(join(repositoryRoot, result.artifacts[0] ?? ''), 'utf8')))
      expect(retained.evidence).toMatchObject({ requests: 0, status: 'completed', exitCode: 0 })
    }
  })

  it('rejects changed candidates without rewriting fixture meaning, and retains explicit unsupported', async () => {
    const test = corpus[0]
    if (test === undefined) throw new Error('Missing corpus')
    const before = JSON.stringify(test)
    const invalid: ToolAdapter = { tool: 'lexaflow', async run(input) { return { version: 'negative-control', boundary: input.boundary, status: 'completed', reason: null, output: { wrong: 'Wrong' }, requests: 0, exitCode: 0, report: null, observations: [] } } }
    expect((await runCorrectnessCase(invalid, test, 'sdk-injection', 'negative')).outcome).toBe('fail')
    expect(JSON.stringify(test)).toBe(before)
    const unsupported = corpus.find(item => item.fixture.fixtureId === 'C12-historical-internals')
    if (unsupported === undefined) throw new Error('Missing unsupported fixture')
    expect((await runCorrectnessCase(lexaflowAdapter, unsupported, 'sdk-injection', 'negative')).outcome).toBe('unsupported')
  })

  it('denies actual hosted TCP/fetch before dispatch with synthetic credentials', async () => {
    const directory = join(compatRoot, '.work/network-probe')
    await mkdir(directory, { recursive: true })
    const probe = await runProcess(process.execPath, ['--input-type=module', '-e', "import {connect} from 'node:net'; for(const options of [{host:'api.anthropic.com',port:443},{host:'127.0.0.1',port:1}]){try{connect(options);throw Error('unexpected network')}catch(error){if(!error.message.includes('OFFLINE_NETWORK_DENIED'))throw error}};try{await fetch('https://api.anthropic.com/v1/messages');throw Error('unexpected fetch')}catch(error){if(!String(error.cause).includes('OFFLINE_NETWORK_DENIED'))throw error};console.log('denied')"], { cwd: directory, env: { PATH: process.env.PATH, HOME: directory, NODE_OPTIONS: `--import=${join(repositoryRoot, 'tests/setup/offline.mjs')}`, ANTHROPIC_API_KEY: 'synthetic-sentinel' } })
    expect(probe.code, probe.stderr).toBe(0)
    expect(probe.stdout).toBe('denied\n')
    expect(probe.stderr).not.toContain('synthetic-sentinel')
  })
})
