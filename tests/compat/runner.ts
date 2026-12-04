import { CandidateSchema, resultKey, type Candidate } from './assessment/schema.ts'
import { HistorySchema, matchesCandidate, sameCandidateContent, type AssessmentHistory } from './assessment/history.ts'
import { isDeepStrictEqual } from 'node:util'
import { mkdir, readFile, readdir, readlink, lstat, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join, relative } from 'node:path'
import { z } from 'zod'
import { hash } from '../consumers/helpers/packages.ts'
import { repositoryRoot, runProcess } from '../consumers/helpers/process.ts'
import { type CorrectnessCase } from './corpus.ts'
import { assertDispatch, assertOfflineTransport } from './network-guard.ts'
import { AdapterEvidenceSchema, BenchmarkFixtureSchema, BenchmarkResultSchema, HarnessLimitsSchema, type AdapterEvidence, type BenchmarkResult, type ToolAdapter } from './schemas.ts'

export const compatRoot = join(repositoryRoot, 'tests/compat')
export const artifactsRoot = join(compatRoot, 'artifacts/offline')
const cells = new Map<string, { limits: ReturnType<typeof HarnessLimitsSchema.parse>; requests: number }>()

export async function treeHashes(directory: string, prefix = ''): Promise<Record<string, string>> {
  const files: Record<string, string> = {}
  let entries
  try { entries = await readdir(join(directory, prefix), { withFileTypes: true }) }
  catch (error) { if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return files; throw error }
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (['node_modules', '.git', '.home'].includes(entry.name)) continue
    const path = join(prefix, entry.name)
    if (entry.isSymbolicLink()) files[path] = hash(`symlink:${await readlink(join(directory, path))}`)
    else if (entry.isDirectory()) Object.assign(files, await treeHashes(directory, path))
    else if (entry.isFile()) files[path] = hash(await readFile(join(directory, path)))
  }
  return files
}

export async function referenceFingerprint(directory: string): Promise<{ treeSha256: string; fileCount: number }> {
  const files = await treeHashes(directory)
  const digest = createHash('sha256')
  let fileCount = 0
  const paths = Object.keys(files).sort((left, right) => {
    const a = left.split('/')
    const b = right.split('/')
    for (let index = 0; index < Math.min(a.length, b.length); index++) {
      const first = a[index] ?? ''
      const second = b[index] ?? ''
      if (first !== second) return first < second ? -1 : 1
    }
    return a.length - b.length
  })
  for (const path of paths) {
    if (!(await lstat(join(directory, path))).isFile()) continue
    digest.update(path).update('\0').update(Buffer.from(files[path] ?? '', 'hex'))
    fileCount++
  }
  return { treeSha256: digest.digest('hex'), fileCount }
}

export async function renderCandidate(evidence: AdapterEvidence, test: CorrectnessCase, directory: string): Promise<boolean | null> {
  if (test.fixture.expectedRuntimeCases.length === 0) return null
  const inputFile = join(directory, 'runtime-input.json')
  await writeFile(inputFile, JSON.stringify({ locale: test.fixture.targetLocale, messages: evidence.output, cases: test.fixture.expectedRuntimeCases }))
  const result = await runProcess(process.execPath, [join(compatRoot, 'runtime-program.mjs'), inputFile], { cwd: directory, env: {
    PATH: process.env.PATH, HOME: join(directory, '.home'), NODE_OPTIONS: `--import=${join(repositoryRoot, 'tests/setup/offline.mjs')}`,
    LEXAFLOW_RUNTIME_MANIFEST: join(repositoryRoot, 'packages/lexaflow-library/package.json'),
  } })
  await writeFile(join(directory, 'runtime.stdout.log'), result.stdout)
  await writeFile(join(directory, 'runtime.stderr.log'), result.stderr)
  if (result.code !== 0) return false
  const runtime = z.object({ version: z.literal('11.4.23'), values: z.array(z.string()) }).parse(JSON.parse(result.stdout))
  return isDeepStrictEqual(runtime.values, test.fixture.expectedRuntimeCases.map(item => item.expected))
}

export async function runCorrectnessCase(adapter: ToolAdapter, test: CorrectnessCase, boundary: AdapterEvidence['boundary'], runId = 'run-1'): Promise<BenchmarkResult> {
  const fixture = BenchmarkFixtureSchema.parse(test.fixture)
  assertOfflineTransport(fixture, 'fake')
  const directory = join(artifactsRoot, runId, adapter.tool, boundary, fixture.fixtureId)
  await rm(directory, { recursive: true, force: true })
  await mkdir(directory, { recursive: true })
  if (test.scenario.initialTarget !== null) {
    const outputDirectory = join(directory, adapter.tool === 'lexaflow' ? 'output' : 'locales')
    await mkdir(outputDirectory, { recursive: true })
    const text = adapter.tool === 'lexaflow' ? JSON.stringify(test.scenario.initialTarget) : `${JSON.stringify(test.scenario.initialTarget, null, 2)}\n`
    await writeFile(join(outputDirectory, `${fixture.targetLocale}.json`), text)
  }
  const before = await treeHashes(directory)
  const started = Date.now()
  const cellId = `${runId}:${adapter.tool}:${boundary}`
  let cell = cells.get(cellId)
  if (cell === undefined) {
    cell = { limits: HarnessLimitsSchema.parse({ maxRequests: 20, deadlineAt: started + 600_000 }), requests: 0 }
    cells.set(cellId, cell)
  }
  assertDispatch(cell.limits, cell.requests)
  const limits = HarnessLimitsSchema.parse({ ...cell.limits, maxRequests: cell.limits.maxRequests - cell.requests })
  const evidence = AdapterEvidenceSchema.parse(await adapter.run({ fixture, projectDir: directory, boundary, scenario: test.scenario, limits }))
  cell.requests += evidence.requests
  if (cell.requests > cell.limits.maxRequests) throw new Error('COMPAT_REQUEST_LIMIT: tool exceeded cell admission')
  const unsupported = evidence.status === 'unsupported'
  if (evidence.boundary !== boundary) throw new Error('Adapter changed the requested execution boundary')
  if (unsupported && evidence.reason === null) throw new Error('Unsupported result requires an explanation')
  const expectedStatus = boundary === 'installed-cli' ? test.expectedCliStatus ?? test.expectedStatus : test.expectedStatus
  const structural = unsupported ? null : evidence.status === expectedStatus && isDeepStrictEqual(evidence.output, test.expectedOutput)
  const runtime = unsupported || evidence.status === 'refused' ? null : await renderCandidate(evidence, test, directory)
  const after = await treeHashes(directory)
  const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort().filter(path => before[path] !== after[path]).map(path => ({ path, before: before[path] ?? null, after: after[path] ?? null }))
  const artifactPath = relative(repositoryRoot, join(directory, 'evidence.json'))
  const result = BenchmarkResultSchema.parse({
    fixtureId: fixture.fixtureId, tool: adapter.tool, version: evidence.version,
    provider: unsupported ? null : boundary === 'sdk-injection' ? 'injected-echo' : 'custom-config-echo',
    model: null, reviewProvider: null, reviewModel: null, locale: fixture.targetLocale,
    outcome: unsupported ? 'unsupported' : structural && runtime !== false ? 'pass' : 'fail',
    reason: unsupported ? evidence.reason : structural && runtime !== false ? null : 'Observed output/status/runtime differed from the shared expected contract; see evidence',
    durationMs: Date.now() - started, inputTokens: null, outputTokens: null, costUsd: null, paidEquivalentUsd: null, billing: unsupported ? null : 'free',
    artifacts: [artifactPath], structuralPass: structural, runtimePass: runtime, assessmentIds: [], activeAssessmentId: null, qualityScores: null,
  })
  const corpusFiles = await Promise.all(test.corpusFiles.map(async path => ({ path: `tests/compat/fixtures/${path}`, sha256: hash(await readFile(join(compatRoot, 'fixtures', path))) })))
  await writeFile(join(directory, 'evidence.json'), `${JSON.stringify({ result, fixture, scenario: test.scenario, corpusFiles, boundary, cell: { id: cellId, limits: cell.limits, requestsAfter: cell.requests }, evidence, writeDiffs: changed, before, after }, null, 2)}\n`)
  return result
}

export function withLinguisticAssessments(resultInput: BenchmarkResult, candidateInput: Candidate, historyInput: AssessmentHistory): BenchmarkResult {
  const result = BenchmarkResultSchema.parse(resultInput)
  const candidate = CandidateSchema.parse(candidateInput)
  const history = HistorySchema.parse(historyInput)
  if (result.fixtureId !== candidate.fixtureId || result.tool !== candidate.tool || result.version !== candidate.version || result.locale !== candidate.locale || result.provider !== candidate.generator.provider || result.model !== candidate.generator.model || result.reviewProvider !== (candidate.reviewer?.provider ?? null) || result.reviewModel !== (candidate.reviewer?.model ?? null)) throw new Error('LINGUISTIC_RESULT_PROVENANCE_MISMATCH')
  const records = history.records.filter(record => resultKey(record.candidate) === resultKey(candidate) || sameCandidateContent(record, candidate))
  if (result.assessmentIds.some(id => !records.some(record => record.assessment.assessmentId === id))) throw new Error('LINGUISTIC_HISTORY_MISSING')
  const selected = history.active.find(active => active.key === resultKey(candidate))
  const active = records.find(record => record.assessment.assessmentId === selected?.assessmentId && matchesCandidate(record, candidate))
  return BenchmarkResultSchema.parse({ ...result, assessmentIds: records.map(record => record.assessment.assessmentId), activeAssessmentId: active?.assessment.assessmentId ?? null, qualityScores: active?.assessment.scores ?? null })
}
