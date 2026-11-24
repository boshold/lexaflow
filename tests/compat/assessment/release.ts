import assert from 'node:assert/strict'
import { z } from 'zod'
import { blindCandidates } from './blinding.ts'
import { frozenLinguisticCorpusHash, type LinguisticCorpus } from './corpus.ts'
import { JudgeResponseSchema } from './judge.ts'
import { CandidateSchema, HashSchema, candidateHash, type Candidate, type AssessmentRecord } from './schema.ts'
import { liveModels } from '../live/transport.ts'

export const ReleaseIdentitySchema = z.object({
  commit: z.string().regex(/^[a-f0-9]{40}$/),
  packageName: z.literal('@bosdev/lexaflow-library'),
  packageVersion: z.string().regex(/^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/),
  packageSha256: HashSchema,
  provider: z.literal('anthropic'),
  model: z.literal(liveModels.generator),
  corpusHash: z.literal(frozenLinguisticCorpusHash),
})
export type ReleaseIdentity = z.infer<typeof ReleaseIdentitySchema>
const Generation = z.object({ provenance: ReleaseIdentitySchema, candidates: z.array(CandidateSchema).length(72) })
const Review = JudgeResponseSchema.extend({ reviewer: z.string().trim().min(1), independent: z.literal(true) })

export function verifyGeneration(corpus: LinguisticCorpus, input: unknown, expected: ReleaseIdentity) {
  const { provenance, candidates } = Generation.parse(input)
  assert.deepEqual(provenance, expected, 'Generation belongs to a different release candidate')
  const remaining = new Set(corpus.targetLocales.flatMap(locale => corpus.fixtureIds.map(id => locale + '/' + id)))
  for (const c of candidates) {
    assert.ok(c.tool === 'lexaflow' && c.version === expected.packageVersion && c.generator.provider === expected.provider && c.generator.model === expected.model, 'Candidate identity mismatch')
    assert.ok(remaining.delete(c.locale + '/' + c.fixtureId), 'Unexpected or duplicate fixture and locale')
  }
  assert.equal(remaining.size, 0, 'Incomplete release corpus')
  const scope = candidateHash(JSON.stringify(provenance))
  return { candidates, scope, ...blindCandidates(corpus, candidates, scope) }
}

export function humanReviewForm(items: readonly { opaqueId: string }[]) {
  return {
    reviewer: '', independent: null,
    assessments: items.map(({ opaqueId }) => ({
      opaqueId, scores: { meaning: null, terminology: null, naturalness: null }, criticalErrors: [], rationale: '',
    })),
  }
}

export function prepareHumanReviews(files: unknown[], bindings: ReadonlyMap<string, Candidate>): AssessmentRecord[] {
  const seen = new Set<string>()
  return files.flatMap(file => {
    const review = Review.parse(file)
    return review.assessments.map(row => {
      const candidate = bindings.get(row.opaqueId)
      assert.ok(candidate && !seen.has(row.opaqueId), 'Unknown, duplicate or stale review ID')
      seen.add(row.opaqueId)
      return { candidate, assessment: {
        assessmentId: candidateHash(JSON.stringify([review.reviewer, row])), fixtureId: candidate.fixtureId, tool: candidate.tool, locale: candidate.locale,
        candidateHash: candidateHash(candidate.candidate), sourceContextHash: candidate.sourceContextHash, rubricVersion: 'lexaflow-linguistic-v1',
        evaluatorKind: 'human', evaluatorId: review.reviewer, independent: true, scores: row.scores,
        criticalErrors: row.criticalErrors, rationale: row.rationale, status: 'human-reviewed',
      } }
    })
  })
}
