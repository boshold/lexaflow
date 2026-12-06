import { releaseReviewForm, prepareReleaseReviews, ReleaseIdentitySchema, verifyGeneration } from './release.ts'
import { sourceCatalog } from '../live/product.ts'
import { buildSourceCatalog } from '../../../packages/lexaflow-library/src/core/source-catalog.js'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { BudgetStore } from '../budget/ledger.ts'
import { budgetSummary, type BudgetCell } from '../budget/schema.ts'
import { InvocationPlanSchema, type InvocationPlan } from '../live-policy.ts'
import { BenchmarkResultSchema } from '../schemas.ts'
import { withLinguisticAssessments } from '../runner.ts'
import { runProcess, repositoryRoot } from '../../consumers/helpers/process.ts'
import { loadLinguisticCorpus, linguisticCorpusHash, frozenLinguisticCorpusHash, linguisticCategories, sourceContextHash, type LinguisticCorpus } from './corpus.ts'
import { blindCandidates } from './blinding.ts'
import { DEFAULT_JUDGE, judgeCandidates, type JudgeTransport } from './judge.ts'
import { CandidateSchema, LinguisticAssessmentSchema, AssessmentRecordSchema, candidateHash, independentJudge, resultKey, type Candidate, type AssessmentRecord } from './schema.ts'
import { AssessmentStore, HistorySchema, retainAssessment, retainAdjudication, selectAssessment, type AssessmentHistory } from './history.ts'
import { evaluateLinguisticPaths, meetsNaturalnessMean } from './aggregate.ts'

let corpus: LinguisticCorpus
const directories: string[] = []
beforeAll(async () => { corpus = await loadLinguisticCorpus() })
afterEach(async () => { await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))) })
async function directory() { const path = await mkdtemp(resolve('tests/compat/.work/assessment-')); directories.push(path); return path }
function candidates(): Candidate[] {
  return corpus.targetLocales.flatMap(locale => corpus.groups.map(group => CandidateSchema.parse({ fixtureId: group.fixtureId, tool: 'lexaflow', version: '0.7.0', locale, generator: { provider: 'anthropic', model: 'claude-haiku-5-5' }, reviewer: null, sourceContextHash: sourceContextHash(group), candidate: JSON.stringify(group.source), support: 'supported', reason: null, structuralPass: true, runtimePass: true })))
}
function record(candidate: Candidate, suffix = 'base', naturalness = 4): AssessmentRecord {
  return AssessmentRecordSchema.parse({ candidate, assessment: { assessmentId: candidateHash(`${resultKey(candidate)}:${suffix}`), fixtureId: candidate.fixtureId, tool: candidate.tool, locale: candidate.locale, candidateHash: candidateHash(candidate.candidate), sourceContextHash: candidate.sourceContextHash, rubricVersion: 'lexaflow-linguistic-v1', evaluatorKind: 'ai', evaluatorId: 'fake-judge', independent: true, judgeProvider: DEFAULT_JUDGE.provider, judgeModel: DEFAULT_JUDGE.model, promptVersion: 'lexaflow-judge-v1', scores: { meaning: 4, terminology: 4, naturalness }, criticalErrors: [], rationale: 'Synthetic protocol test, not real language evaluation.', status: 'ai-provisional' } })
}
function historyFor(values: Candidate[]): AssessmentHistory {
  let history: AssessmentHistory = { records: [], adjudications: [], active: [] }
  for (const candidate of values) { const entry = record(candidate); history = selectAssessment(retainAssessment(history, entry), candidate, entry.assessment.assessmentId) }
  return history
}
function first<T>(values: readonly T[]): T { const value = values[0]; if (value === undefined) throw new Error('TEST_ITEM_MISSING'); return value }
function benchmark(candidate: Candidate) {
  return BenchmarkResultSchema.parse({ fixtureId: candidate.fixtureId, tool: candidate.tool, version: candidate.version, provider: candidate.generator.provider, model: candidate.generator.model, reviewProvider: null, reviewModel: null, locale: candidate.locale, outcome: 'pass', reason: null, durationMs: 1, inputTokens: null, outputTokens: null, costUsd: null, paidEquivalentUsd: null, billing: 'free', artifacts: [], structuralPass: true, runtimePass: true, assessmentIds: [], activeAssessmentId: null, qualityScores: null })
}
const plan: InvocationPlan = { invocationId: 'fake-judge-1', runId: 'fake-assessment', cellId: 'fake-cell', tool: 'lexaflow', purpose: 'judge', provider: DEFAULT_JUDGE.provider, model: DEFAULT_JUDGE.model, billing: 'free', liveCallsAllowed: true, sdkRetries: 0, outputBoundSupported: true, maxOutputTokens: 20000, pricing: null }
async function budget() { const store = new BudgetStore(join(await directory(), 'fake-budget'), 'fake-assessment'); await store.initialize(); await store.openCell({ cellId: plan.cellId, tool: plan.tool, provider: 'anthropic', model: 'claude-haiku-5-5' }); return store }
const fakeJudge: JudgeTransport = async ({ request }, control) => {
  expect(control.maxRetries).toBe(0)
  return { value: { assessments: request.items.map(item => ({ opaqueId: item.opaqueId, scores: { meaning: 4, terminology: 4, naturalness: 4 }, criticalErrors: [], rationale: 'Fake judge protocol test only.' })) }, chargedUsd: 0, knownChargedUsd: 0 }
}

describe('frozen sample and blinded judge protocol', () => {
  it('freezes 24 invented groups, category balance, locales and canonical source/context hashes', async () => {
    expect(corpus.groups).toHaveLength(24)
    expect(corpus.fixtureIds).toEqual(corpus.groups.map(group => group.fixtureId))
    expect(corpus.targetLocales).toEqual(['en', 'pl', 'ja'])
    for (const category of linguisticCategories) expect(corpus.groups.filter(group => group.category === category)).toHaveLength(4)
    expect(linguisticCorpusHash(corpus)).toBe(frozenLinguisticCorpusHash)
    const group = corpus.groups[0]; if (group === undefined) throw new Error('TEST_GROUP_MISSING')
    expect(sourceContextHash({ ...group, context: `${group.context} changed` })).not.toBe(sourceContextHash(group))
    expect(linguisticCorpusHash(await loadLinguisticCorpus())).toBe(frozenLinguisticCorpusHash)
    const changed = structuredClone(corpus); const changedGroup = changed.groups[0]; if (changedGroup === undefined) throw new Error('TEST_GROUP_MISSING'); changedGroup.context += ' mutated'
    expect(() => blindCandidates(changed, candidates())).toThrow('CORPUS_FROZEN')
    expect(() => evaluateLinguisticPaths(changed, candidates(), historyFor(candidates()))).toThrow('CORPUS_FROZEN')
  })
  it('renders all source controls through the real pinned runtime, including typed array paths', async () => {
    const work = await directory()
    let vectors = 0
    for (const group of corpus.groups) {
      const input = join(work, 'runtime.json')
      await writeFile(input, JSON.stringify({ locale: 'de', messages: group.source, cases: group.runtimeCases }))
      const result = await runProcess(process.execPath, ['tests/compat/runtime-program.mjs', input], { cwd: repositoryRoot, env: { PATH: process.env.PATH, HOME: work, NODE_OPTIONS: `--import=${join(repositoryRoot, 'tests/setup/offline.mjs')}`, LEXAFLOW_RUNTIME_MANIFEST: join(repositoryRoot, 'packages/lexaflow-library/package.json') } })
      expect(result.code, `${group.fixtureId}: ${result.stderr}`).toBe(0)
      expect(JSON.parse(result.stdout)).toEqual({ version: '11.4.23', values: group.runtimeCases.map(test => test.expected) })
      vectors += group.runtimeCases.length
    }
    expect(vectors).toBe(34)
    expect(linguisticCorpusHash(corpus)).toBe(frozenLinguisticCorpusHash)
  })
  it('blinds identities and deterministically shuffles independently of input order', () => {
    const values = candidates()
    const batch = blindCandidates(corpus, values)
    expect(batch.request).toEqual(blindCandidates(corpus, [...values].reverse()).request)
    const encoded = JSON.stringify(batch.request)
    for (const identity of ['lexaflow', 'fixture', 'anthropic', 'claude-haiku', 'claude-opus']) expect(encoded).not.toContain(identity)
    expect(batch.request.items.map(item => item.opaqueId)).not.toEqual(values.map(candidate => candidateHash(candidate.candidate)))
    expect(batch.bindings.size).toBe(72)
  })
  it('batches the full 72-item sample into one admitted judge invocation and maps scores back without identities', async () => {
    const store = await budget()
    const records = await judgeCandidates(store, plan, corpus, candidates(), async (input, control) => {
      expect((await store.read()).entries).toMatchObject([{ state: 'reserved', purpose: 'judge', cellId: 'fake-cell' }])
      expect(input.system.toLowerCase()).toContain('ai-provisional')
      expect(input.system).toContain('meaning-reversal')
      expect(input.system).not.toContain('lexaflow')
      return fakeJudge(input, control)
    })
    expect(records).toHaveLength(72)
    expect(records.every(row => row.assessment.status === 'ai-provisional' && row.assessment.independent)).toBe(true)
    expect((await store.read()).entries).toMatchObject([{ purpose: 'judge', state: 'settled', chargedUsd: 0 }])
  })
  it.each(['missing', 'duplicate', 'unknown'] as const)('refuses %s judge responses while retaining the admitted call', async fault => {
    const store = await budget()
    await expect(judgeCandidates(store, plan, corpus, [first(candidates())], async (input, control) => {
      const response = await fakeJudge(input, control)
      const value = { assessments: input.request.items.map(item => ({ opaqueId: item.opaqueId, scores: { meaning: 4, terminology: 4, naturalness: 4 }, criticalErrors: [], rationale: 'Synthetic' })) }
      if (fault === 'missing') value.assessments = []
      if (fault === 'duplicate') value.assessments.push(...value.assessments)
      if (fault === 'unknown' && value.assessments[0] !== undefined) value.assessments[0].opaqueId = 'f'.repeat(64)
      return { ...response, value }
    })).rejects.toThrow()
    expect((await store.read()).entries).toMatchObject([{ state: 'settled' }])
  })
  const mismatchedCells: Array<Pick<BudgetCell, 'tool' | 'provider' | 'model'>> = [
    { tool: 'fixture', provider: 'anthropic', model: 'claude-haiku-5-5' },
    { tool: 'lexaflow', provider: 'other-provider', model: 'claude-haiku-5-5' },
    { tool: 'lexaflow', provider: 'anthropic', model: 'gpt-6-luna' },
  ]
  it.each(mismatchedCells)('rejects persisted cell identity $tool/$provider/$model mismatches without a request or debit', async identity => {
    const store = await budget()
    await store.openCell({ cellId: 'mismatched-cell', ...identity })
    let calls = 0
    await expect(judgeCandidates(store, { ...plan, cellId: 'mismatched-cell', billing: 'paid', maxInputTokens: 200000, pricing: { version: 'fake-v1', inputUsdPerMillion: 1, outputUsdPerMillion: 1 } }, corpus, [first(candidates())], async (input, control) => { calls++; return fakeJudge(input, control) })).rejects.toThrow('LINGUISTIC_JUDGE_CELL_MISMATCH')
    expect(calls).toBe(0)
    expect((await store.read()).entries).toEqual([])
    expect(budgetSummary(await store.read()).committedUsd).toBe(0)
  })
  it('attributes an independently priced judge to the matching generator cell without requiring identical judge provenance', async () => {
    const store = await budget()
    const independentPlan = { ...plan, provider: 'independent-provider', model: 'independent-model', billing: 'paid', maxInputTokens: 200000, pricing: { version: 'fake-v1', inputUsdPerMillion: 1, outputUsdPerMillion: 1 } }
    const records = await judgeCandidates(store, InvocationPlanSchema.parse(independentPlan), corpus, [first(candidates())], async (input, control) => ({ ...await fakeJudge(input, control), chargedUsd: 0.01, knownChargedUsd: 0.01 }))
    expect(records[0]?.assessment).toMatchObject({ independent: true, judgeProvider: 'independent-provider', judgeModel: 'independent-model' })
    expect(await store.readCell(plan.cellId)).toMatchObject({ tool: 'lexaflow', provider: 'anthropic', model: 'claude-haiku-5-5' })
    expect((await store.read()).entries).toMatchObject([{ cellId: plan.cellId, purpose: 'judge', provider: 'independent-provider', model: 'independent-model', state: 'settled', chargedUsd: 0.01 }])
    expect(budgetSummary(await store.read()).committedUsd).toBe(0.01)
  })
  it('marks same-author judging non-independent and excludes it from acceptance', async () => {
    const value = first(candidates())
    expect(independentJudge(value, value.generator)).toBe(false)
    expect(independentJudge({ ...value, reviewer: DEFAULT_JUDGE }, DEFAULT_JUDGE)).toBe(false)
    const store = await budget()
    const records = await judgeCandidates(store, { ...plan, model: value.generator.model }, corpus, [value], fakeJudge)
    expect(records[0]?.assessment.independent).toBe(false)
    const entry = records[0]; if (entry === undefined) throw new Error('TEST_RECORD_MISSING')
    const history = selectAssessment(retainAssessment({ records: [], adjudications: [], active: [] }, entry), value, entry.assessment.assessmentId)
    expect(evaluateLinguisticPaths(corpus, [value], history).paths.find(path => path.path.includes('en'))?.assessed).toBe(0)
  })
  it('rejects unsupported, wrong-cell and stale-source candidates before reservation or transport', async () => {
    const store = await budget()
    const value = first(candidates())
    let calls = 0
    const dispatch: JudgeTransport = async (input, control) => { calls++; return fakeJudge(input, control) }
    await expect(judgeCandidates(store, plan, corpus, [{ ...value, support: 'unsupported', reason: 'No equivalent', structuralPass: null, runtimePass: null }], dispatch)).rejects.toThrow('NOT_READY')
    await expect(judgeCandidates(store, { ...plan, tool: 'fixture' }, corpus, [value], dispatch)).rejects.toThrow('CELL_MISMATCH')
    await expect(judgeCandidates(store, plan, corpus, [{ ...value, sourceContextHash: 'a'.repeat(64) }], dispatch)).rejects.toThrow('CORPUS_MISMATCH')
    await expect(judgeCandidates(store, { ...plan, billing: 'paid', maxInputTokens: 1, pricing: { version: 'fake', inputUsdPerMillion: 1, outputUsdPerMillion: 1 } }, corpus, [value], dispatch)).rejects.toThrow('INPUT_BOUND')
    expect(calls).toBe(0)
    expect((await store.read()).entries).toEqual([])
  })
})

describe('strict provenance, retained history and complete path gates', () => {
  it('validates every score, hash, critical taxonomy and AI/human status', () => {
    const base = record(first(candidates()))
    expect(() => LinguisticAssessmentSchema.parse({ ...base.assessment, candidateHash: 'bad' })).toThrow()
    expect(() => LinguisticAssessmentSchema.parse({ ...base.assessment, scores: { meaning: 4.1, terminology: 5, naturalness: 5 } })).toThrow()
    expect(() => LinguisticAssessmentSchema.parse({ ...base.assessment, status: 'human-reviewed' })).toThrow()
    expect(() => LinguisticAssessmentSchema.parse({ ...base.assessment, judgeModel: undefined })).toThrow()
    expect(() => LinguisticAssessmentSchema.parse({ ...base.assessment, criticalErrors: [{ code: 'minor', reason: 'No' }] })).toThrow()
    expect(() => AssessmentRecordSchema.parse({ ...base, assessment: { ...base.assessment, judgeModel: base.candidate.generator.model } })).toThrow()
    expect(LinguisticAssessmentSchema.parse({ ...base.assessment, evaluatorKind: 'human', status: 'human-reviewed', judgeProvider: undefined, judgeModel: undefined, promptVersion: undefined }).status).toBe('human-reviewed')
  })
  it('passes only a complete independent sample per locale, always provisionally for AI', () => {
    const values = candidates()
    const report = evaluateLinguisticPaths(corpus, values, historyFor(values))
    expect(report.linguisticGate).toBe('pass')
    expect(report.paths).toHaveLength(3)
    for (const path of report.paths) expect(path).toMatchObject({ expected: 24, assessed: 24, linguisticGate: 'pass', status: 'ai-provisional', meanNaturalness: 4 })
  })
  it('cannot pass with one absent assessment, omitted candidate, omitted locale or unsupported case', () => {
    const values = candidates()
    const history = historyFor(values)
    const entry = history.records[0]; if (entry === undefined) throw new Error('TEST_RECORD_MISSING')
    const missing = { ...history, records: history.records.slice(1), active: history.active.filter(row => row.assessmentId !== entry.assessment.assessmentId) }
    expect(evaluateLinguisticPaths(corpus, values, missing).linguisticGate).toBe('not-evaluated')
    expect(evaluateLinguisticPaths(corpus, values.slice(1), history).linguisticGate).toBe('not-evaluated')
    const englishOnly = values.filter(row => row.locale === 'en')
    const report = evaluateLinguisticPaths(corpus, englishOnly, history)
    expect(report.paths.filter(row => row.assessed === 0)).toHaveLength(2)
    expect(report.linguisticGate).toBe('not-evaluated')
    const unsupported = values.map((row, index) => index === 0 ? CandidateSchema.parse({ ...row, support: 'unsupported', reason: 'Cannot represent', structuralPass: null, runtimePass: null }) : row)
    expect(evaluateLinguisticPaths(corpus, unsupported, history).paths.find(row => row.unsupported.length > 0)?.linguisticGate).toBe('not-evaluated')
  })
  it.each(['meaning', 'terminology', 'naturalness'] as const)('enforces every individual %s floor', dimension => {
    const values = candidates(); const history = historyFor(values)
    const entry = history.records[0]; if (entry === undefined) throw new Error('TEST_RECORD_MISSING')
    entry.assessment.scores[dimension] = dimension === 'naturalness' ? 2 : 3
    expect(evaluateLinguisticPaths(corpus, values, history).linguisticGate).toBe('fail')
  })
  it('rejects 3.99 without rounding and keeps locale means separate', () => {
    expect(meetsNaturalnessMean(3.99)).toBe(false); expect(meetsNaturalnessMean(4)).toBe(true)
    const values = candidates(); const history = historyFor(values)
    for (const entry of history.records) entry.assessment.scores.naturalness = entry.candidate.locale === 'ja' ? 3 : 5
    const report = evaluateLinguisticPaths(corpus, values, history)
    expect(report.linguisticGate).toBe('fail')
    expect(report.paths.find(row => row.path.endsWith('"ja"]'))).toMatchObject({ meanNaturalness: 3, linguisticGate: 'fail' })
    expect(report.paths.find(row => row.path.endsWith('"en"]'))?.linguisticGate).toBe('pass')
    const boundary = historyFor(values); const entry = boundary.records[0]; if (entry === undefined) throw new Error('TEST_RECORD_MISSING')
    entry.assessment.scores.naturalness = 3
    expect(evaluateLinguisticPaths(corpus, values, boundary).paths.find(row => row.path.endsWith('"en"]'))?.meanNaturalness).toBeLessThan(4)
    const second = boundary.records[1]; if (second === undefined) throw new Error('TEST_RECORD_MISSING')
    second.assessment.scores.naturalness = 5
    expect(evaluateLinguisticPaths(corpus, values, boundary).linguisticGate).toBe('pass')
  })
  it('retains prior criticals across active switches until explicit independent adjudication', () => {
    const values = candidates(); const value = first(values)
    let history = historyFor(values)
    const flagged = record(value, 'critical'); flagged.assessment.criticalErrors = [{ code: 'meaning-reversal', reason: 'Negation reversed in this synthetic example.' }]
    history = retainAssessment(history, flagged)
    expect(evaluateLinguisticPaths(corpus, values, history).paths[0]?.unresolvedCriticalErrors).toBe(1)
    history = selectAssessment(history, value, flagged.assessment.assessmentId)
    const clean = record(value, 'second-opinion')
    history = selectAssessment(retainAssessment(history, clean), value, clean.assessment.assessmentId)
    expect(evaluateLinguisticPaths(corpus, values, history).linguisticGate).toBe('fail')
    const relabeled = values.map(candidate => candidate.fixtureId === value.fixtureId && candidate.locale === value.locale ? { ...candidate, reviewer: { provider: 'other', model: 'different-reviewer' } } : candidate)
    expect(evaluateLinguisticPaths(corpus, relabeled, history).paths[0]?.unresolvedCriticalErrors).toBe(1)
    const unsupported = values.map(candidate => candidate.fixtureId === value.fixtureId && candidate.locale === value.locale ? CandidateSchema.parse({ ...candidate, support: 'unsupported', reason: 'Relabeled', structuralPass: null, runtimePass: null }) : candidate)
    expect(evaluateLinguisticPaths(corpus, unsupported, history).paths[0]?.unresolvedCriticalErrors).toBe(1)
    const changed = { ...value, candidate: `${value.candidate} corrected` }; const corrected = record(changed, 'critical-correction')
    const correctedHistory = selectAssessment(retainAssessment(history, corrected), changed, corrected.assessment.assessmentId)
    const correctedValues = values.map(candidate => resultKey(candidate) === resultKey(value) ? changed : candidate)
    expect(evaluateLinguisticPaths(corpus, correctedValues, correctedHistory).linguisticGate).toBe('pass')
    expect(correctedHistory.records.some(candidate => candidate.assessment.assessmentId === flagged.assessment.assessmentId)).toBe(true)
    history = retainAdjudication(history, { adjudicationId: 'explicit-resolution', assessmentId: flagged.assessment.assessmentId, candidateHash: flagged.assessment.candidateHash, sourceContextHash: flagged.assessment.sourceContextHash, resolution: 'resolved', rationale: 'Retained independent second opinion explicitly resolves the synthetic negation disagreement.', evaluatorId: 'fake-adjudicator', evidenceAssessmentId: clean.assessment.assessmentId, artifacts: ['tests/compat/artifacts/fake-adjudication.json'] })
    expect(evaluateLinguisticPaths(corpus, values, history).linguisticGate).toBe('pass')
    history = retainAdjudication(history, { ...history.adjudications[0], adjudicationId: 'retained-dispute', resolution: 'disputed' })
    expect(evaluateLinguisticPaths(corpus, values, history).linguisticGate).toBe('fail')
  })
  it('refuses stale bytes/source/provenance, reassesses corrected candidates and retains old records', () => {
    const values = candidates(); const value = first(values); let history = historyFor(values)
    const changed = { ...value, candidate: `${value.candidate} corrected` }
    expect(() => selectAssessment(history, changed, record(value).assessment.assessmentId)).toThrow('STALE')
    expect(withLinguisticAssessments(benchmark(changed), changed, history).qualityScores).toBeNull()
    const corrected = record(changed, 'corrected')
    history = selectAssessment(retainAssessment(history, corrected), changed, corrected.assessment.assessmentId)
    const result = withLinguisticAssessments(benchmark(changed), changed, history)
    expect(result.assessmentIds).toHaveLength(2)
    expect(result.activeAssessmentId).toBe(corrected.assessment.assessmentId)
    expect(result.qualityScores).toEqual(corrected.assessment.scores)
    expect(() => selectAssessment(history, { ...changed, sourceContextHash: 'a'.repeat(64) }, corrected.assessment.assessmentId)).toThrow('STALE')
    expect(() => selectAssessment(history, { ...changed, reviewer: DEFAULT_JUDGE }, corrected.assessment.assessmentId)).toThrow('STALE')
    expect(() => retainAssessment(history, { ...corrected, assessment: { ...corrected.assessment, rationale: 'Replacement' } })).toThrow('CONFLICT')
    expect(() => withLinguisticAssessments({ ...benchmark(changed), assessmentIds: ['missing-history'] }, changed, history)).toThrow('HISTORY_MISSING')
  })
  it('persists every record and adjudication, with explicit active selection and conflict refusal', async () => {
    const store = new AssessmentStore(join(await directory(), 'history'))
    const value = first(candidates()); const one = record(value); const two = record(value, 'second')
    one.assessment.criticalErrors = [{ code: 'wrong-action', reason: 'Synthetic retained discrepancy.' }]
    await store.append(one); await store.append(two); await store.append(one)
    await store.select(value, one.assessment.assessmentId); await store.select(value, two.assessment.assessmentId)
    await store.adjudicate({ adjudicationId: 'stored-resolution', assessmentId: one.assessment.assessmentId, candidateHash: one.assessment.candidateHash, sourceContextHash: one.assessment.sourceContextHash, resolution: 'resolved', rationale: 'Independent retained evidence resolves the synthetic discrepancy.', evaluatorId: 'fake-adjudicator', evidenceAssessmentId: two.assessment.assessmentId, artifacts: ['tests/compat/artifacts/synthetic-resolution.json'] })
    const loaded = await new AssessmentStore(store.directory).read()
    expect(loaded.records).toHaveLength(2)
    expect(loaded.adjudications).toHaveLength(1)
    expect(loaded.active).toEqual([{ key: resultKey(value), assessmentId: two.assessment.assessmentId }])
    await expect(store.append({ ...one, assessment: { ...one.assessment, rationale: 'Overwrite attempt' } })).rejects.toThrow('CONFLICT')
    const original = await readFile(join(store.directory, 'records', `${candidateHash(one.assessment.assessmentId)}.json`), 'utf8')
    expect(original).not.toContain('Overwrite attempt')
    expect(() => HistorySchema.parse({ ...loaded, records: [one, one] })).toThrow()
    const recordPath = join(store.directory, 'records', `${candidateHash(one.assessment.assessmentId)}.json`)
    await writeFile(recordPath, '{corrupt')
    await expect(store.read()).rejects.toThrow()
    expect(await readFile(recordPath, 'utf8')).toBe('{corrupt')
  })
})

it('preserves frozen gendered values as native source variants for the release profile', () => {
  const group = corpus.groups.find(group => group.source.reviewers !== undefined)
  if (!group) throw new Error('Missing gendered reviewer fixture')

  const plain = sourceCatalog([group], false)
  const native = buildSourceCatalog(sourceCatalog([group], true), { file: 'release.json', namespace: 'release' }).entries
  expect(plain[group.fixtureId]).toEqual(group.source)
  expect(Object.fromEntries(native.map(entry => [entry.contextVariant, entry.value]))).toEqual(group.source.reviewers)
  expect(native.every(entry => entry.context?.includes(group.context))).toBe(true)
})

describe('stable release evidence', () => {
  const identity = ReleaseIdentitySchema.parse({ commit: '1'.repeat(40), packageName: '@bosdev/lexaflow-library', packageVersion: '0.11.0', packageSha256: 'a'.repeat(64), provider: 'anthropic', model: 'claude-haiku-5-5', corpusHash: frozenLinguisticCorpusHash })
  it('accepts stable major and minor releases and rejects malformed versions', () => {
    for (const version of ['0.10.1', '0.11.0', '1.0.0']) {
      expect(ReleaseIdentitySchema.safeParse({ ...identity, packageVersion: version }).success).toBe(true)
    }
    for (const version of ['1', 'v1.0.0', '01.0.0', '1.0.00', '0.11.0-rc.1']) {
      expect(ReleaseIdentitySchema.safeParse({ ...identity, packageVersion: version }).success).toBe(false)
    }
  })

  function generation() {
    return { candidates: candidates().map(candidate => ({ ...candidate, version: identity.packageVersion })), provenance: identity }
  }
  it('binds evidence to the selected release model', () => {
    const input = generation()
    const opus = ReleaseIdentitySchema.parse({ ...identity, model: 'claude-opus-5-5' })
    const alternate = {
      provenance: opus,
      candidates: input.candidates.map(candidate => ({ ...candidate, generator: { ...candidate.generator, model: opus.model } })),
    }
    expect(verifyGeneration(corpus, alternate, opus).scope).not.toBe(verifyGeneration(corpus, input, identity).scope)
    expect(() => verifyGeneration(corpus, alternate, identity)).toThrow('different release candidate')
    expect(() => verifyGeneration(corpus, { ...input, provenance: opus }, opus)).toThrow('Candidate identity mismatch')
  })
  it.each(['commit', 'packageSha256'] as const)('rejects missing %s', key => {
    const input = generation()
    expect(() => verifyGeneration(corpus, { ...input, provenance: { ...identity, [key]: undefined } }, identity)).toThrow()
  })
  it('rejects wrong package versions, old commits and repacked tarballs', () => {
    const input = generation()
    for (const field of [{ packageVersion: '0.9.1' }, { commit: '2'.repeat(40) }, { packageSha256: 'b'.repeat(64) }]) {
      expect(() => verifyGeneration(corpus, { ...input, provenance: { ...identity, ...field } }, identity)).toThrow()
    }
    expect(() => verifyGeneration(corpus, { ...input, candidates: candidates() }, identity)).toThrow('identity mismatch')
  })
  it('requires every locale and fixture exactly once, even with different output bytes', () => {
    const input = generation()
    input.candidates.pop()
    expect(() => verifyGeneration(corpus, input, identity)).toThrow()
    input.candidates.push({ ...input.candidates[0]!, candidate: 'different' })
    expect(() => verifyGeneration(corpus, input, identity)).toThrow('duplicate fixture')
  })
  it('scopes blank response forms to the reviewed language and requires explicit ratings', () => {
    const { request, bindings } = verifyGeneration(corpus, generation(), identity)
    const items = request.items.filter(row => row.targetLocale === 'ja')
    const form = releaseReviewForm(items)
    expect(form.assessments.map(row => row.opaqueId)).toEqual(items.map(row => row.opaqueId))
    expect(form.assessments).toHaveLength(24)
    expect(() => prepareReleaseReviews([{ ...form, reviewer: 'fixture', independent: true }], bindings)).toThrow()
  })
  it('rejects repeated and cross-build reviews before producing records for storage', () => {
    const input = generation()
    const { request, bindings } = verifyGeneration(corpus, input, identity)
    const file = { reviewer: 'fixture', independent: true, assessments: [{ opaqueId: request.items[0]!.opaqueId, scores: { meaning: 5, terminology: 5, naturalness: 5 }, criticalErrors: [], rationale: 'Synthetic control' }] }
    expect(() => prepareReleaseReviews([file, file], bindings)).toThrow('duplicate')
    const other = { ...identity, commit: '2'.repeat(40) }
    const previous = verifyGeneration(corpus, { ...input, provenance: other }, other)
    expect(() => prepareReleaseReviews([file], previous.bindings)).toThrow('stale')
  })
  it('requires agent provenance from a reviewer separate from the generator and editor', () => {
    const input = generation()
    const editor = { provider: 'fixture-provider', model: 'fixture-editor' }
    input.candidates = input.candidates.map(candidate => ({ ...candidate, reviewer: editor }))
    const { request, bindings } = verifyGeneration(corpus, { ...input, reviewerKind: 'agent' }, identity)
    const form = releaseReviewForm(request.items, 'agent')
    expect(form).toMatchObject({ reviewerKind: 'agent', agent: { provider: '', model: '' } })
    const review = {
      ...form, reviewer: 'fixture-agent', independent: true,
      assessments: [{ opaqueId: first(request.items).opaqueId, scores: { meaning: 5, terminology: 5, naturalness: 5 }, criticalErrors: [], rationale: 'Synthetic control' }],
    }
    const human = { reviewer: 'fixture-human', independent: true, assessments: review.assessments }
    expect(() => prepareReleaseReviews([human], bindings, 'agent')).toThrow('Review kind')
    const separate = { provider: 'fixture-provider', model: 'fixture-agent-model' }
    expect(() => prepareReleaseReviews([review], bindings, 'agent')).toThrow()
    expect(() => prepareReleaseReviews([{ ...review, agent: separate, independent: false }], bindings, 'agent')).toThrow()
    expect(() => prepareReleaseReviews([{ ...review, agent: { provider: identity.provider, model: identity.model } }], bindings, 'agent')).toThrow('independence')
    expect(() => prepareReleaseReviews([{ ...review, agent: editor }], bindings, 'agent')).toThrow('independence')
    expect(first(prepareReleaseReviews([{ ...review, agent: separate }], bindings, 'agent')).assessment).toMatchObject({
      evaluatorId: 'fixture-agent', evaluatorKind: 'agent', status: 'agent-reviewed',
      judgeProvider: separate.provider, judgeModel: separate.model,
    })
  })

  it('gates each language with complete human or agent review evidence', () => {
    const input = generation()
    const batch = verifyGeneration(corpus, input, identity)
    const rows = batch.request.items.map(item => ({ opaqueId: item.opaqueId, scores: { meaning: 5, terminology: 5, naturalness: 5 }, criticalErrors: [], rationale: 'Synthetic control' }))
    const score = (assessments: unknown[], reviewerKind: 'human' | 'agent' = 'human') => {
      const agent = { provider: 'fixture-provider', model: 'fixture-agent-model' }
      const records = prepareReleaseReviews([{ reviewer: 'fixture', independent: true, assessments, reviewerKind,
        ...(reviewerKind === 'agent' ? { agent } : {}),
      }], batch.bindings, reviewerKind)
      const active = records.map(({ candidate, assessment }) => ({ key: resultKey(candidate), assessmentId: assessment.assessmentId }))
      return evaluateLinguisticPaths(corpus, input.candidates, { records, active, adjudications: [] })
    }
    expect(score(rows).paths.every(path => path.status === 'human-reviewed' && path.linguisticGate === 'pass')).toBe(true)
    expect(score(rows, 'agent').paths.every(path => path.status === 'agent-reviewed' && path.linguisticGate === 'pass')).toBe(true)
    expect(score(rows.slice(1), 'agent').linguisticGate).toBe('not-evaluated')
    expect(score(rows.map(row => batch.bindings.get(row.opaqueId)?.locale === 'ja' ? { ...row, scores: { ...row.scores, naturalness: 3 } } : row)).linguisticGate).toBe('fail')
    expect(score(rows.map((row, index) => index ? row : { ...row, criticalErrors: [{ code: 'wrong-action', reason: 'Synthetic control' }] })).linguisticGate).toBe('fail')
  })
})
