import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { currentConsumers, assertInstalledProduct } from '../../consumers/helpers/packages.ts'
import { repositoryRoot, runProcess, workRoot } from '../../consumers/helpers/process.ts'
import { ReleaseIdentitySchema, ReleaseModelSchema, verifyGeneration, releaseReviewForm, prepareReleaseReviews } from '../assessment/release.ts'
import { frozenLinguisticCorpusHash, loadLinguisticCorpus } from '../assessment/corpus.ts'
import { AssessmentStore } from '../assessment/history.ts'
import { evaluateLinguisticPaths } from '../assessment/aggregate.ts'
import { BudgetStore, validationStateDirectory } from '../budget/ledger.ts'
import { budgetSummary } from '../budget/schema.ts'
import { loadValidationCredentials } from '../credentials.ts'
import { requireLiveOptIn } from '../live-policy.ts'
import { collectCandidates, liveArtifactRoot, releaseDispatch, sameTreeShape } from './release-support.ts'
import { readTarget, releaseGlossary, releaseInstructions, releaseReview, runLexaflow } from './product.ts'
import { releaseTrace } from './release-trace.ts'
import { liveModels, withBudgetedAnthropic, type HttpAttempt } from './transport.ts'

const corpus = await loadLinguisticCorpus()
const [operation, directory, ...reviewFiles] = process.argv.slice(2)
const model = ReleaseModelSchema.parse(process.env.LEXAFLOW_RELEASE_MODEL ?? liveModels.generator)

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

async function generate(reviewerKind: 'human' | 'agent') {
  requireLiveOptIn(process.env)
  if (process.env.LEXAFLOW_VALIDATION_CORPUS_SHA256 !== frozenLinguisticCorpusHash) throw new Error('LIVE_CORPUS_APPROVAL_REQUIRED')
  assert.equal(process.env.LEXAFLOW_RELEASE_BUDGET_USD, '10', 'Release generation requires a $10 allowance')
  const key = (await loadValidationCredentials()).anthropicApiKey()
  const identity = await currentReleaseIdentity()
  const workspace = join(workRoot, 'api')
  const store = new BudgetStore(join(validationStateDirectory, '..', 'release-haiku'), 'release-haiku', 10)
  await store.initialize()
  const runId = randomUUID()
  const path = join(liveArtifactRoot, runId)
  await mkdir(path, { recursive: true, mode: 0o700 })
  const trace = releaseTrace(corpus, globalThis.fetch)
  const dispatches = []
  const locales = corpus.targetLocales.map(locale => ({ locale, directory: join(path, locale), cellId: `release:${runId}:${locale}` }))
  for (const { locale, directory, cellId } of locales) {
    const attempts: HttpAttempt[] = []
    const outcome = await releaseDispatch(async () => {
      const cell = await store.openCell({ cellId, tool: 'lexaflow', provider: 'anthropic', model })
      const signal = AbortSignal.timeout(Math.max(1, cell.deadlineAt - Date.now()))
      return withBudgetedAnthropic({ tool: 'lexaflow', model, store, runId, cellId, attempts },
        () => runLexaflow(directory, corpus, 'anthropic', model, key, signal, cell.deadlineAt, undefined, false, workspace, 'cldr', locale), trace.fetcher)
    })
    dispatches.push({ locale, cellId, ...outcome, attempts })
    await writeFile(join(path, 'dispatch.json'), JSON.stringify(dispatches, null, 2))
    if (outcome.interrupted) break
  }
  if (dispatches.some(dispatch => !dispatch.succeeded)) {
    await trace.write(path)
    const incomplete = []
    for (const { locale, directory } of locales) {
      const target = await readTarget(directory, locale)
      for (const group of corpus.groups) {
        if (!sameTreeShape(group.source, target?.[group.fixtureId])) incomplete.push({ locale, fixtureId: group.fixtureId })
      }
    }
    await writeFile(join(path, 'incomplete.json'), JSON.stringify({ provenance: identity, incomplete }, null, 2))
    throw new Error('Generation incomplete: see dispatch.json and incomplete.json in ' + path)
  }
  const budget = budgetSummary(await store.read())
  assert.equal(budget.unknownPaidCharges, false)
  const batches = []
  for (const { locale, directory } of locales) {
    batches.push(await collectCandidates({ directory, corpus, tool: 'lexaflow', provider: 'anthropic', model },
      identity.packageVersion, null, workspace, 'cldr', locale))
  }
  const candidates = batches.flatMap(batch => batch.candidates)
  const runtime = batches.flatMap(batch => batch.runtime)
  assert.ok(candidates.every(candidate => candidate.structuralPass && candidate.runtimePass), 'Release runtime checks failed')
  const batch = verifyGeneration(corpus, { candidates, provenance: identity, reviewerKind }, identity)
  const provenance = { settings: { glossary: releaseGlossary, customInstructions: releaseInstructions, pipePlurals: 'cldr', contextMode: 'source-metadata', variantMode: 'native', ...releaseReview, reviewModel: model, promptCache: false, formality: 'default', temperature: 0.2, reasoning: 'none', batchSize: 100, retries: 2 }, ...identity, cellIds: dispatches.map(dispatch => dispatch.cellId), budget, attempts: dispatches.flatMap(dispatch => dispatch.attempts) }
  await writeFile(join(path, 'generation.json'), JSON.stringify({ provenance, candidates, runtime, reviewerKind }, null, 2))
  await copyFile(join(import.meta.dirname, '../assessment/prompts/lexaflow-linguistic-v1.md'), join(path, 'rubric.md'))
  for (const locale of corpus.targetLocales) {
    const items = batch.request.items.filter(item => item.targetLocale === locale)
    assert.equal(items.length, 24)
    await writeFile(join(path, locale + '.json'), JSON.stringify(items, null, 2))
    await writeFile(join(path, locale + '-review.json'), JSON.stringify(releaseReviewForm(items, reviewerKind), null, 2))
  }
  console.log(path)
}

async function score(path: string) {
  const identity = await currentReleaseIdentity()
  const input: unknown = JSON.parse(await readFile(join(path, 'generation.json'), 'utf8'))
  const { candidates, bindings, scope, reviewerKind } = verifyGeneration(corpus, input, identity)
  const files: unknown[] = await Promise.all(reviewFiles.map(async file => JSON.parse(await readFile(file, 'utf8'))))
  const records = prepareReleaseReviews(files, bindings, reviewerKind)
  const legacyStore = join(path, 'human-assessments', scope)
  const store = new AssessmentStore(existsSync(legacyStore) ? legacyStore : join(path, 'release-assessments', scope))
  for (const record of records) {
    await store.append(record)
    await store.select(record.candidate, record.assessment.assessmentId)
  }
  const report = evaluateLinguisticPaths(corpus, candidates, await store.read())
  const reviewStatus = reviewerKind === 'agent' ? 'agent-reviewed' : 'human-reviewed'
  const complete = report.paths.length === corpus.targetLocales.length && report.paths.every(path =>
    path.status === reviewStatus && path.assessed === path.expected)
  const scoreOutOf100 = complete ? 100 * report.paths.reduce((sum, path) =>
    sum + (path.meanMeaning ?? 0) + (path.meanTerminology ?? 0) + (path.meanNaturalness ?? 0), 0) / (15 * report.paths.length) : null
  console.log(JSON.stringify({ provenance: identity, ...report, scoreOutOf100 }, null, 2))
  if (scoreOutOf100 === null || scoreOutOf100 < 95 || report.linguisticGate !== 'pass') process.exitCode = 1
}

if (operation === 'generate' && (directory === undefined || directory === '--agent') && reviewFiles.length === 0) {
  await generate(directory === '--agent' ? 'agent' : 'human')
} else if (operation === 'score' && directory) await score(directory)
else throw new Error('Use generate [--agent], or score <run directory> [review files...]')
