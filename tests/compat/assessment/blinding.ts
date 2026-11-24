import { z } from 'zod'
import { RuntimeCaseSchema } from '../schemas.ts'
import { CandidateSchema, candidateHash, resultKey, type Candidate } from './schema.ts'
import { LinguisticCorpusSchema, sourceContextHash, linguisticCorpusHash, frozenLinguisticCorpusHash, type LinguisticCorpus } from './corpus.ts'

export const JudgeItemSchema = z.object({
  opaqueId: z.string().regex(/^[a-f0-9]{64}$/), sourceLocale: z.literal('de'), targetLocale: z.enum(['en', 'pl', 'ja']),
  source: z.record(z.string(), z.unknown()), context: z.string(), glossary: z.record(z.string(), z.string()), runtimeCases: z.array(RuntimeCaseSchema), candidate: z.string(),
}).strict()
export const JudgeRequestSchema = z.object({ promptVersion: z.literal('blinded-judge-v1'), rubricVersion: z.literal('linguistic-v1'), corpusVersion: z.string().min(1), items: z.array(JudgeItemSchema).min(1).max(72) }).strict()
export type JudgeRequest = z.infer<typeof JudgeRequestSchema>
export interface BlindBatch { request: JudgeRequest; bindings: Map<string, Candidate> }
export function blindCandidates(corpusInput: LinguisticCorpus, candidateInputs: Candidate[], releaseScope?: string): BlindBatch {
  const corpus = LinguisticCorpusSchema.parse(corpusInput)
  if (linguisticCorpusHash(corpus) !== frozenLinguisticCorpusHash) throw new Error('LINGUISTIC_CORPUS_FROZEN')
  const bindings = new Map<string, Candidate>()
  const items = candidateInputs.map(input => {
    const candidate = CandidateSchema.parse(input)
    const group = corpus.groups.find(row => row.fixtureId === candidate.fixtureId)
    if (group === undefined || sourceContextHash(group) !== candidate.sourceContextHash) throw new Error('LINGUISTIC_CORPUS_MISMATCH')
    if (candidate.support !== 'supported' || candidate.structuralPass !== true || candidate.runtimePass !== true) throw new Error('LINGUISTIC_CANDIDATE_NOT_READY')
    const opaqueId = candidateHash(JSON.stringify([corpus.orderSeed, resultKey(candidate), candidateHash(candidate.candidate), candidate.sourceContextHash, ...(releaseScope === undefined ? [] : [releaseScope])]))
    if (bindings.has(opaqueId)) throw new Error('LINGUISTIC_DUPLICATE_CANDIDATE')
    bindings.set(opaqueId, candidate)
    return JudgeItemSchema.parse({ opaqueId, sourceLocale: corpus.sourceLocale, targetLocale: candidate.locale, source: group.source, context: group.context, glossary: group.glossary, runtimeCases: group.runtimeCases, candidate: candidate.candidate })
  })
  items.sort((a, b) => candidateHash(`${corpus.orderSeed}:${a.opaqueId}`).localeCompare(candidateHash(`${corpus.orderSeed}:${b.opaqueId}`)))
  return { request: JudgeRequestSchema.parse({ promptVersion: 'blinded-judge-v1', rubricVersion: 'linguistic-v1', corpusVersion: corpus.corpusVersion, items }), bindings }
}
