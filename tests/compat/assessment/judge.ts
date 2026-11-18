import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import { QualityScoresSchema } from '../schemas.ts'
import { BudgetStore } from '../budget/ledger.ts'
import { invokeWithBudget, type DispatchControl, type PricedDispatchResult } from '../budget/reservations.ts'
import { InvocationPlanSchema, type InvocationPlan } from '../live-policy.ts'
import { blindCandidates, type JudgeRequest } from './blinding.ts'
import { type LinguisticCorpus } from './corpus.ts'
import { CriticalErrorSchema, AssessmentRecordSchema, candidateHash, independentJudge, type AssessmentRecord, type Candidate } from './schema.ts'

export const DEFAULT_JUDGE = Object.freeze({ provider: 'anthropic', model: 'claude-opus-5-5' })
export const JudgeResponseSchema = z.object({ assessments: z.array(z.object({ opaqueId: z.string().regex(/^[a-f0-9]{64}$/), scores: QualityScoresSchema, criticalErrors: z.array(CriticalErrorSchema), rationale: z.string().trim().min(1) }).strict()).min(1).max(72) }).strict()
export interface JudgeInput { system: string; request: JudgeRequest }
export function judgeInputTokenBound(input: JudgeInput): number { return Buffer.byteLength(JSON.stringify(input), 'utf8') + 1024 }
export type JudgeTransport = (input: JudgeInput, control: DispatchControl) => Promise<PricedDispatchResult<unknown>>
export async function judgeCandidates(store: BudgetStore, planInput: InvocationPlan, corpus: LinguisticCorpus, candidates: Candidate[], transport: JudgeTransport): Promise<AssessmentRecord[]> {
  const plan = InvocationPlanSchema.parse(planInput)
  if (plan.purpose !== 'judge' || candidates.some(candidate => candidate.tool !== plan.tool)) throw new Error('LINGUISTIC_JUDGE_CELL_MISMATCH')
  const generatorPaths = new Set(candidates.map(candidate => JSON.stringify([candidate.tool, candidate.generator])))
  if (generatorPaths.size !== 1) throw new Error('LINGUISTIC_JUDGE_CELL_MISMATCH')
  const batch = blindCandidates(corpus, candidates)
  const cell = await store.readCell(plan.cellId)
  if (candidates.some(candidate => candidate.tool !== cell.tool || candidate.generator.provider !== cell.provider || candidate.generator.model !== cell.model)) throw new Error('LINGUISTIC_JUDGE_CELL_MISMATCH')
  const prompt = await readFile(new URL('./prompts/lexaflow-judge-v1.md', import.meta.url), 'utf8')
  const rubric = await readFile(new URL('./prompts/lexaflow-linguistic-v1.md', import.meta.url), 'utf8')
  const system = `${prompt}\n\n${rubric}`.replaceAll('lexaflow-judge-v1', 'blinded-judge-v1').replaceAll('lexaflow-linguistic-v1', 'linguistic-v1')
  const input = { system, request: batch.request }
  if (plan.billing === 'paid' && (plan.maxInputTokens === undefined || plan.maxInputTokens < judgeInputTokenBound(input))) throw new Error('LINGUISTIC_JUDGE_INPUT_BOUND')
  const response = await invokeWithBudget(store, plan, control => transport(input, control))
  const parsed = JudgeResponseSchema.parse(response)
  const identities = parsed.assessments.map(row => row.opaqueId)
  if (new Set(identities).size !== identities.length || identities.length !== batch.bindings.size || identities.some(id => !batch.bindings.has(id))) throw new Error('LINGUISTIC_JUDGE_INCOMPLETE_RESPONSE')
  return parsed.assessments.map(row => {
    const candidate = batch.bindings.get(row.opaqueId)
    if (candidate === undefined) throw new Error('LINGUISTIC_JUDGE_UNKNOWN_ID')
    return AssessmentRecordSchema.parse({ candidate, assessment: {
      assessmentId: candidateHash(JSON.stringify([plan.invocationId, row.opaqueId])), fixtureId: candidate.fixtureId, tool: candidate.tool, locale: candidate.locale,
      candidateHash: candidateHash(candidate.candidate), sourceContextHash: candidate.sourceContextHash, rubricVersion: 'lexaflow-linguistic-v1',
      evaluatorKind: 'ai', evaluatorId: 'independent-ai-judge', independent: independentJudge(candidate, { provider: plan.provider, model: plan.model }),
      judgeProvider: plan.provider, judgeModel: plan.model, promptVersion: 'lexaflow-judge-v1', scores: row.scores, criticalErrors: row.criticalErrors, rationale: row.rationale, status: 'ai-provisional',
    } })
  })
}
