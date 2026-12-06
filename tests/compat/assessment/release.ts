import assert from 'node:assert/strict'
import { z } from 'zod'
import { blindCandidates } from './blinding.ts'
import { frozenLinguisticCorpusHash, type LinguisticCorpus } from './corpus.ts'
import { JudgeResponseSchema } from './judge.ts'
import { AssessmentRecordSchema, CandidateSchema, HashSchema, IdentitySchema, candidateHash, type Candidate, type AssessmentRecord } from './schema.ts'
import { liveModels } from '../live/transport.ts'

export const ReleaseModelSchema = z.enum([liveModels.generator, liveModels.judge])
export const ReleaseIdentitySchema = z.object({
  commit: z.string().regex(/^[a-f0-9]{40}$/),
  packageName: z.literal('@bosdev/lexaflow-library'),
  packageVersion: z.string().regex(/^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/),
  packageSha256: HashSchema,
  provider: z.literal('anthropic'),
  model: ReleaseModelSchema,
  corpusHash: z.literal(frozenLinguisticCorpusHash),
})
export type ReleaseIdentity = z.infer<typeof ReleaseIdentitySchema>
const Generation = z.object({ provenance: ReleaseIdentitySchema, candidates: z.array(CandidateSchema).length(72), reviewerKind: z.enum(['human', 'agent']).default('human') })
const ReviewBase = JudgeResponseSchema.extend({ reviewer: z.string().trim().min(1), independent: z.literal(true) })
const Review = z.union([
  ReviewBase.extend({ reviewerKind: z.literal('human').optional() }),
  ReviewBase.extend({ reviewerKind: z.literal('agent'), agent: IdentitySchema }),
])

export function verifyGeneration(corpus: LinguisticCorpus, input: unknown, expected: ReleaseIdentity) {
  const { provenance, candidates, reviewerKind } = Generation.parse(input)
  assert.deepEqual(provenance, expected, 'Generation belongs to a different release candidate')
  const remaining = new Set(corpus.targetLocales.flatMap(locale => corpus.fixtureIds.map(id => locale + '/' + id)))
  for (const c of candidates) {
    assert.ok(c.tool === 'lexaflow' && c.version === expected.packageVersion && c.generator.provider === expected.provider && c.generator.model === expected.model, 'Candidate identity mismatch')
    assert.ok(remaining.delete(c.locale + '/' + c.fixtureId), 'Unexpected or duplicate fixture and locale')
  }
  assert.equal(remaining.size, 0, 'Incomplete release corpus')
  const scope = candidateHash(JSON.stringify(reviewerKind === 'agent' ? [provenance, reviewerKind] : provenance))
  return { candidates, scope, reviewerKind, ...blindCandidates(corpus, candidates, scope) }
}

export function releaseReviewForm(items: readonly { opaqueId: string }[], reviewerKind: 'human' | 'agent' = 'human') {
  return {
    reviewer: '', independent: null,
    ...(reviewerKind === 'agent' ? { reviewerKind, agent: { provider: '', model: '' } } : {}),
    assessments: items.map(({ opaqueId }) => ({
      opaqueId, scores: { meaning: null, terminology: null, naturalness: null }, criticalErrors: [], rationale: '',
    })),
  }
}

export function prepareReleaseReviews(files: unknown[], bindings: ReadonlyMap<string, Candidate>, reviewerKind: 'human' | 'agent' = 'human'): AssessmentRecord[] {
  const seen = new Set<string>()
  return files.flatMap(file => {
    const review = Review.parse(file)
    assert.equal(review.reviewerKind ?? 'human', reviewerKind, 'Review kind differs from the frozen generation')
    return review.assessments.map(row => {
      const candidate = bindings.get(row.opaqueId)
      assert.ok(candidate && !seen.has(row.opaqueId), 'Unknown, duplicate or stale review ID')
      seen.add(row.opaqueId)
      const agent = review.reviewerKind === 'agent' ? review.agent : undefined
      return AssessmentRecordSchema.parse({ candidate, assessment: {
        assessmentId: candidateHash(JSON.stringify(agent ? [review.reviewer, agent, row] : [review.reviewer, row])),
        fixtureId: candidate.fixtureId, tool: candidate.tool, locale: candidate.locale,
        candidateHash: candidateHash(candidate.candidate), sourceContextHash: candidate.sourceContextHash, rubricVersion: 'lexaflow-linguistic-v1',
        evaluatorKind: agent ? 'agent' : 'human', evaluatorId: review.reviewer, independent: true, scores: row.scores,
        criticalErrors: row.criticalErrors, rationale: row.rationale, status: agent ? 'agent-reviewed' : 'human-reviewed',
        ...(agent ? { judgeProvider: agent.provider, judgeModel: agent.model } : {}),
      } })
    })
  })
}
