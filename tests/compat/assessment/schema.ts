import { createHash } from 'node:crypto'
import { z } from 'zod'
import { QualityScoresSchema } from '../schemas.ts'

export const HashSchema = z.string().regex(/^[a-f0-9]{64}$/)
export const IdentitySchema = z.object({ provider: z.string().min(1), model: z.string().min(1) }).strict()
export const CandidateSchema = z.object({
  fixtureId: z.string().min(1), tool: z.enum(['lexaflow', 'fixture']), version: z.string().min(1), locale: z.enum(['en', 'pl', 'ja']),
  generator: IdentitySchema, reviewer: IdentitySchema.nullable(), sourceContextHash: HashSchema, candidate: z.string(),
  support: z.enum(['supported', 'unsupported']), reason: z.string().min(1).nullable(), structuralPass: z.boolean().nullable(), runtimePass: z.boolean().nullable(),
}).strict().superRefine((value, context) => {
  if (value.support === 'unsupported' && (value.reason === null || value.structuralPass !== null || value.runtimePass !== null)) context.addIssue({ code: 'custom', message: 'Unsupported candidates need a reason and cannot claim checks' })
})
export const CriticalErrorSchema = z.object({
  code: z.enum(['meaning-reversal', 'wrong-action', 'wrong-actor-permission', 'wrong-quantity-time', 'essential-omission-addition', 'wrong-language', 'unusable']), reason: z.string().trim().min(1),
}).strict()
export const LinguisticAssessmentSchema = z.object({
  assessmentId: z.string().min(1), fixtureId: z.string().min(1), tool: z.enum(['lexaflow', 'fixture']), locale: z.enum(['en', 'pl', 'ja']),
  candidateHash: HashSchema, sourceContextHash: HashSchema, rubricVersion: z.literal('lexaflow-linguistic-v1'),
  evaluatorKind: z.enum(['ai', 'human', 'agent']), evaluatorId: z.string().trim().min(1), independent: z.boolean(),
  judgeProvider: z.string().min(1).optional(), judgeModel: z.string().min(1).optional(), promptVersion: z.string().min(1).optional(),
  scores: QualityScoresSchema, criticalErrors: z.array(CriticalErrorSchema), rationale: z.string().trim().min(1), status: z.enum(['ai-provisional', 'human-reviewed', 'agent-reviewed']),
}).strict().superRefine((value, context) => {
  if (value.evaluatorKind === 'ai' && (value.status !== 'ai-provisional' || value.judgeProvider === undefined || value.judgeModel === undefined || value.promptVersion === undefined)) context.addIssue({ code: 'custom', message: 'AI assessments require provisional status and judge provenance' })
  if (value.evaluatorKind === 'human' && value.status !== 'human-reviewed') context.addIssue({ code: 'custom', message: 'Human assessments must remain separate from AI provenance' })
  if (value.evaluatorKind === 'agent' && (value.status !== 'agent-reviewed' || value.judgeProvider === undefined || value.judgeModel === undefined || !value.independent)) context.addIssue({ code: 'custom', message: 'Agent reviews require independent reviewer provenance and agent-reviewed status' })
})
export type Candidate = z.infer<typeof CandidateSchema>
export type Identity = z.infer<typeof IdentitySchema>
export type LinguisticAssessment = z.infer<typeof LinguisticAssessmentSchema>
export function candidateHash(candidate: string): string { return createHash('sha256').update(candidate, 'utf8').digest('hex') }
export function independentJudge(candidate: Candidate, judge: Identity): boolean {
  const same = (author: Identity) => author.provider === judge.provider && author.model === judge.model
  return !same(candidate.generator) && (candidate.reviewer === null || !same(candidate.reviewer))
}
export const AssessmentRecordSchema = z.object({ candidate: CandidateSchema, assessment: LinguisticAssessmentSchema }).strict().superRefine(({ candidate, assessment }, context) => {
  if (candidate.support !== 'supported' || assessment.fixtureId !== candidate.fixtureId || assessment.tool !== candidate.tool || assessment.locale !== candidate.locale || assessment.candidateHash !== candidateHash(candidate.candidate) || assessment.sourceContextHash !== candidate.sourceContextHash) context.addIssue({ code: 'custom', message: 'Assessment must match the exact supported candidate and source/context' })
  if (assessment.evaluatorKind !== 'human' && assessment.independent !== independentJudge(candidate, { provider: assessment.judgeProvider ?? '', model: assessment.judgeModel ?? '' })) context.addIssue({ code: 'custom', message: 'Judge independence disagrees with author provenance' })
})
export const AdjudicationSchema = z.object({
  adjudicationId: z.string().min(1), assessmentId: z.string().min(1), candidateHash: HashSchema, sourceContextHash: HashSchema,
  resolution: z.enum(['resolved', 'disputed']), rationale: z.string().trim().min(1), evaluatorId: z.string().trim().min(1),
  evidenceAssessmentId: z.string().min(1), artifacts: z.array(z.string().min(1).refine(value => !value.startsWith('/') && !value.includes('\\') && !value.split('/').includes('..'))).min(1),
}).strict()
export type AssessmentRecord = z.infer<typeof AssessmentRecordSchema>
export type Adjudication = z.infer<typeof AdjudicationSchema>
export function resultKey(candidate: Candidate): string { return JSON.stringify([candidate.tool, candidate.generator.provider, candidate.generator.model, candidate.locale, candidate.fixtureId]) }
export function pathKey(candidate: Candidate): string { return JSON.stringify([candidate.tool, candidate.generator.provider, candidate.generator.model, candidate.locale]) }
