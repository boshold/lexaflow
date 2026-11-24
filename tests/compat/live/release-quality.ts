import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { currentConsumers, assertInstalledProduct } from '../../consumers/helpers/packages.ts'
import { repositoryRoot, runProcess, workRoot } from '../../consumers/helpers/process.ts'
import { ReleaseIdentitySchema, verifyGeneration, prepareHumanReviews } from '../assessment/release.ts'
import { frozenLinguisticCorpusHash, loadLinguisticCorpus } from '../assessment/corpus.ts'
import { AssessmentStore } from '../assessment/history.ts'
import { evaluateLinguisticPaths } from '../assessment/aggregate.ts'
import { BudgetStore, validationStateDirectory } from '../budget/ledger.ts'
import { budgetSummary } from '../budget/schema.ts'
import { loadValidationCredentials } from '../credentials.ts'
import { collectCandidates, liveArtifactRoot, productSucceeded, safeProductReport, type GenerationContext } from './orchestrator.ts'
import { releaseGlossary, runLexaflow } from './product.ts'
import { liveModels, withBudgetedAnthropic } from './transport.ts'

const corpus = await loadLinguisticCorpus()
const [operation, directory, ...reviewFiles] = process.argv.slice(2)
const model = liveModels.generator

async function currentReleaseIdentity() {
  const setup = await currentConsumers()
  const artifact = setup.artifacts.find(item => item.artifact === 'library')
  assert.ok(artifact)
  const workspace = join(workRoot, 'api')
  await assertInstalledProduct(join(workspace, 'node_modules/@bosdev/lexaflow-library'), artifact, workspace)
  const git = await runProcess('git', ['rev-parse', 'HEAD'], { cwd: repositoryRoot })
  assert.equal(git.code, 0)
  const status = await runProcess('git', ['status', '--porcelain'], { cwd: repositoryRoot })
  assert.equal(status.code, 0)
  assert.equal(status.stdout.trim(), '', 'Freeze the candidate commit before generating release evidence')
  const manifest = z.object({ name: z.string(), version: z.string() }).parse(artifact.manifest)
  return ReleaseIdentitySchema.parse({ commit: git.stdout.trim(), packageName: manifest.name, packageVersion: manifest.version,
    packageSha256: artifact.sha256, provider: 'anthropic', model, corpusHash: frozenLinguisticCorpusHash })
}

async function generate() {
  assert.equal(process.env.LEXAFLOW_RELEASE_BUDGET_USD, '10', 'Release generation requires a $10 allowance')
  const key = (await loadValidationCredentials()).anthropicApiKey()
  const identity = await currentReleaseIdentity()
  const workspace = join(workRoot, 'api')
  const store = new BudgetStore(join(validationStateDirectory, '..', 'release-haiku'), 'release-haiku', 10)
  await store.initialize()
  const runId = randomUUID()
  const cellId = 'release:' + runId
  const cell = await store.openCell({ cellId, tool: 'lexaflow', provider: 'anthropic', model })
  const path = join(liveArtifactRoot, runId)
  await mkdir(path, { recursive: true, mode: 0o700 })
  const context: GenerationContext = { directory: path, tool: 'lexaflow', provider: 'anthropic', model, cellId, runId, corpus, store, attempts: [], signal: AbortSignal.timeout(Math.max(1, cell.deadlineAt - Date.now())), deadlineAt: cell.deadlineAt, probe: false }
  const result = await withBudgetedAnthropic(context, () => runLexaflow(path, corpus, 'anthropic', model, key, context.signal, cell.deadlineAt, undefined, false, workspace, 'cldr'))
  await writeFile(join(path, 'dispatch.json'), JSON.stringify({ result: safeProductReport(result), attempts: context.attempts }, null, 2))
  assert.ok(productSucceeded(result), 'Generation incomplete: ' + path)
  const budget = budgetSummary(await store.read())
  assert.equal(budget.unknownPaidCharges, false)
  const { candidates, runtime } = await collectCandidates(context, identity.packageVersion, null, workspace, 'cldr')
  assert.ok(candidates.every(candidate => candidate.structuralPass && candidate.runtimePass), 'Release runtime checks failed')
  const batch = verifyGeneration(corpus, { candidates, provenance: identity }, identity)
  const provenance = { settings: { glossary: releaseGlossary, pipePlurals: 'cldr', review: true, reviewModel: model, promptCache: false, formality: 'default', temperature: 0.2, reasoning: 'none', batchSize: 100, retries: 2 }, ...identity, cellId, budget, attempts: context.attempts }
  await writeFile(join(path, 'generation.json'), JSON.stringify({ provenance, candidates, runtime }, null, 2))
  for (const locale of corpus.targetLocales) {
    const items = batch.request.items.filter(item => item.targetLocale === locale)
    assert.equal(items.length, 24)
    await writeFile(join(path, locale + '.json'), JSON.stringify(items, null, 2))
  }
  console.log(path)
}

async function score(path: string) {
  const identity = await currentReleaseIdentity()
  const input: unknown = JSON.parse(await readFile(join(path, 'generation.json'), 'utf8'))
  const { candidates, bindings, scope } = verifyGeneration(corpus, input, identity)
  const files: unknown[] = await Promise.all(reviewFiles.map(async file => JSON.parse(await readFile(file, 'utf8'))))
  const records = prepareHumanReviews(files, bindings)
  const store = new AssessmentStore(join(path, 'human-assessments', scope))
  for (const record of records) {
    await store.append(record)
    await store.select(record.candidate, record.assessment.assessmentId)
  }
  const report = evaluateLinguisticPaths(corpus, candidates, await store.read())
  const complete = report.paths.length === 3 && report.paths.every(path => path.status === 'human-reviewed' && path.assessed === path.expected)
  const scoreOutOf100 = complete ? 100 * report.paths.reduce((sum, path) =>
    sum + (path.meanMeaning ?? 0) + (path.meanTerminology ?? 0) + (path.meanNaturalness ?? 0), 0) / (15 * report.paths.length) : null
  console.log(JSON.stringify({ provenance: identity, ...report, scoreOutOf100 }, null, 2))
  if (scoreOutOf100 === null || scoreOutOf100 < 95 || report.paths.some(path => path.status !== 'human-reviewed' || path.linguisticGate !== 'pass')) process.exitCode = 1
}

if (operation === 'generate' && directory === undefined) await generate()
else if (operation === 'score' && directory) await score(directory)
else throw new Error('Use generate, or score <run directory> [review files...]')
