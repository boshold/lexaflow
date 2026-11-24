import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { AssessmentRecordSchema, AdjudicationSchema, candidateHash, resultKey, type Candidate, type AssessmentRecord, type Adjudication } from './schema.ts'

const ActiveSchema = z.object({ key: z.string(), assessmentId: z.string().min(1) }).strict()
export const HistorySchema = z.object({ records: z.array(AssessmentRecordSchema), adjudications: z.array(AdjudicationSchema), active: z.array(ActiveSchema) }).strict().superRefine((history, context) => {
  if (new Set(history.records.map(row => row.assessment.assessmentId)).size !== history.records.length || new Set(history.adjudications.map(row => row.adjudicationId)).size !== history.adjudications.length || new Set(history.active.map(row => row.key)).size !== history.active.length) context.addIssue({ code: 'custom', message: 'History identities must be unique' })
  for (const active of history.active) if (!history.records.some(row => row.assessment.assessmentId === active.assessmentId && resultKey(row.candidate) === active.key)) context.addIssue({ code: 'custom', message: 'Active assessment must be retained for its result' })
  for (const adjudication of history.adjudications) {
    const flagged = history.records.find(row => row.assessment.assessmentId === adjudication.assessmentId)
    const evidence = history.records.find(row => row.assessment.assessmentId === adjudication.evidenceAssessmentId)
    if (flagged === undefined || evidence === undefined || flagged.assessment.criticalErrors.length === 0 || flagged.assessment.candidateHash !== adjudication.candidateHash || flagged.assessment.sourceContextHash !== adjudication.sourceContextHash || !matchesCandidate(evidence, flagged.candidate) || !evidence.assessment.independent || (adjudication.resolution === 'resolved' && evidence.assessment.criticalErrors.length !== 0)) context.addIssue({ code: 'custom', message: 'Adjudication requires retained independent evidence for the flagged candidate' })
  }
})
export type AssessmentHistory = z.infer<typeof HistorySchema>
export function sameCandidateContent(record: AssessmentRecord, candidate: Candidate): boolean {
  return record.candidate.fixtureId === candidate.fixtureId && record.candidate.tool === candidate.tool && record.candidate.locale === candidate.locale && record.assessment.candidateHash === candidateHash(candidate.candidate) && record.assessment.sourceContextHash === candidate.sourceContextHash
}
export function matchesCandidate(record: AssessmentRecord, candidate: Candidate): boolean {
  return resultKey(record.candidate) === resultKey(candidate) && record.candidate.version === candidate.version && isDeepStrictEqual(record.candidate.reviewer, candidate.reviewer) && record.assessment.candidateHash === candidateHash(candidate.candidate) && record.assessment.sourceContextHash === candidate.sourceContextHash
}
export function retainAssessment(history: AssessmentHistory, input: AssessmentRecord): AssessmentHistory {
  const record = AssessmentRecordSchema.parse(input)
  const previous = history.records.find(row => row.assessment.assessmentId === record.assessment.assessmentId)
  if (previous !== undefined) {
    if (!isDeepStrictEqual(previous, record)) throw new Error('ASSESSMENT_ID_CONFLICT')
    return HistorySchema.parse(history)
  }
  return HistorySchema.parse({ ...history, records: [...history.records, record] })
}
export function selectAssessment(history: AssessmentHistory, candidate: Candidate, assessmentId: string): AssessmentHistory {
  const record = history.records.find(row => row.assessment.assessmentId === assessmentId)
  if (record === undefined || !matchesCandidate(record, candidate)) throw new Error('ASSESSMENT_STALE_OR_MISSING')
  const key = resultKey(candidate)
  return HistorySchema.parse({ ...history, active: [...history.active.filter(row => row.key !== key), { key, assessmentId }] })
}
export function retainAdjudication(history: AssessmentHistory, input: Adjudication): AssessmentHistory {
  const adjudication = AdjudicationSchema.parse(input)
  const previous = history.adjudications.find(row => row.adjudicationId === adjudication.adjudicationId)
  if (previous !== undefined) {
    if (!isDeepStrictEqual(previous, adjudication)) throw new Error('ADJUDICATION_ID_CONFLICT')
    return HistorySchema.parse(history)
  }
  return HistorySchema.parse({ ...history, adjudications: [...history.adjudications, adjudication] })
}

export class AssessmentStore {
  readonly directory: string
  constructor(directory: string) { this.directory = directory }
  async read(): Promise<AssessmentHistory> {
    const records = await this.readDirectory('records', AssessmentRecordSchema)
    const adjudications = await this.readDirectory('adjudications', AdjudicationSchema)
    const active = await this.readDirectory('active', ActiveSchema)
    return HistorySchema.parse({ records, adjudications, active })
  }
  async append(record: AssessmentRecord): Promise<void> {
    const parsed = AssessmentRecordSchema.parse(record)
    retainAssessment(await this.read(), parsed)
    await this.writeImmutable('records', parsed.assessment.assessmentId, parsed)
  }
  async adjudicate(adjudication: Adjudication): Promise<void> {
    const parsed = AdjudicationSchema.parse(adjudication)
    retainAdjudication(await this.read(), parsed)
    await this.writeImmutable('adjudications', parsed.adjudicationId, parsed)
  }
  async select(candidate: Candidate, assessmentId: string): Promise<void> {
    const history = selectAssessment(await this.read(), candidate, assessmentId)
    const key = resultKey(candidate)
    const active = history.active.find(row => row.key === key)
    if (active === undefined) throw new Error('ASSESSMENT_SELECTION_MISSING')
    const directory = join(this.directory, 'active')
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const destination = join(directory, `${candidateHash(key)}.json`)
    const temporary = `${destination}.${process.pid}.${randomUUID()}.tmp`
    await writeFile(temporary, `${JSON.stringify(active)}\n`, { mode: 0o600, flag: 'wx' })
    await rename(temporary, destination)
  }
  private async readDirectory<T>(name: string, schema: z.ZodType<T>): Promise<T[]> {
    const directory = join(this.directory, name)
    let files
    try { files = await readdir(directory, { withFileTypes: true }) }
    catch (error) { if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return []; throw error }
    const results: T[] = []
    for (const file of files.sort((a, b) => a.name.localeCompare(b.name))) {
      if (file.name.endsWith('.tmp')) continue
      if (!file.isFile() || !/^[a-f0-9]{64}\.json$/.test(file.name)) throw new Error('ASSESSMENT_HISTORY_INVALID')
      results.push(schema.parse(JSON.parse(await readFile(join(directory, file.name), 'utf8'))))
    }
    return results
  }
  private async writeImmutable(name: string, id: string, value: unknown): Promise<void> {
    const directory = join(this.directory, name)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const destination = join(directory, `${candidateHash(id)}.json`)
    const text = `${JSON.stringify(value)}\n`
    try { await writeFile(destination, text, { flag: 'wx', mode: 0o600 }) }
    catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
      if (await readFile(destination, 'utf8') !== text) throw new Error('ASSESSMENT_ID_CONFLICT')
    }
  }
}
