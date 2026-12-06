import { z } from 'zod'
import { CandidateSchema, candidateHash, pathKey, resultKey, type Candidate, type LinguisticAssessment } from './schema.ts'
import { HistorySchema, matchesCandidate, sameCandidateContent, type AssessmentHistory } from './history.ts'
import { LinguisticCorpusSchema, sourceContextHash, linguisticCorpusHash, frozenLinguisticCorpusHash, type LinguisticCorpus } from './corpus.ts'

function zCell(value: string): [string, string, string] { return z.tuple([z.string(), z.string(), z.string()]).parse(JSON.parse(value)) }
export interface LinguisticPathReport {
  path: string
  expected: number
  assessed: number
  missing: string[]
  unsupported: string[]
  invalid: string[]
  unresolvedCriticalErrors: number
  meanMeaning: number | null
  meanTerminology: number | null
  meanNaturalness: number | null
  linguisticGate: 'pass' | 'fail' | 'not-evaluated'
  status: LinguisticAssessment['status'] | 'not-evaluated'
}
export function meetsNaturalnessMean(mean: number): boolean { return Number.isFinite(mean) && mean >= 4 }
export function evaluateLinguisticPaths(corpusInput: LinguisticCorpus, candidateInput: Candidate[], historyInput: AssessmentHistory): { corpusVersion: string; paths: LinguisticPathReport[]; linguisticGate: 'pass' | 'fail' | 'not-evaluated' } {
  const corpus = LinguisticCorpusSchema.parse(corpusInput)
  if (linguisticCorpusHash(corpus) !== frozenLinguisticCorpusHash) throw new Error('LINGUISTIC_CORPUS_FROZEN')
  const candidates = candidateInput.map(candidate => CandidateSchema.parse(candidate))
  const history = HistorySchema.parse(historyInput)
  const keys = candidates.map(resultKey)
  if (new Set(keys).size !== keys.length) throw new Error('LINGUISTIC_DUPLICATE_CANDIDATE')
  for (const candidate of candidates) {
    const group = corpus.groups.find(row => row.fixtureId === candidate.fixtureId)
    if (group === undefined || candidate.sourceContextHash !== sourceContextHash(group)) throw new Error('LINGUISTIC_CORPUS_MISMATCH')
  }
  const paths: LinguisticPathReport[] = []
  const cells = [...new Set(candidates.map(candidate => JSON.stringify([candidate.tool, candidate.generator.provider, candidate.generator.model])))].map(value => zCell(value))
  const expectedPaths = cells.flatMap(cell => corpus.targetLocales.map(locale => JSON.stringify([...cell, locale])))
  for (const path of expectedPaths.sort()) {
    const pathCandidates = candidates.filter(candidate => pathKey(candidate) === path)
    const report: LinguisticPathReport = { path, expected: corpus.fixtureIds.length, assessed: 0, missing: [], unsupported: [], invalid: [], unresolvedCriticalErrors: 0, meanMeaning: null, meanTerminology: null, meanNaturalness: null, linguisticGate: 'not-evaluated', status: 'not-evaluated' }
    const scores = []
    const reviewKinds = new Set<LinguisticAssessment['evaluatorKind']>()
    let thresholdFailure = false
    for (const fixtureId of corpus.fixtureIds) {
      const candidate = pathCandidates.find(row => row.fixtureId === fixtureId)
      if (candidate === undefined) { report.missing.push(fixtureId); continue }
      for (const record of history.records.filter(row => sameCandidateContent(row, candidate))) {
        if (record.assessment.candidateHash !== candidateHash(candidate.candidate)) continue
        const adjudications = history.adjudications.filter(row => row.assessmentId === record.assessment.assessmentId)
        if (!adjudications.some(row => row.resolution === 'resolved') || adjudications.some(row => row.resolution === 'disputed')) report.unresolvedCriticalErrors += record.assessment.criticalErrors.length
      }
      if (candidate.support === 'unsupported') { report.unsupported.push(fixtureId); continue }
      if (candidate.structuralPass !== true || candidate.runtimePass !== true) { report.invalid.push(fixtureId); continue }
      const currentRecords = history.records.filter(row => matchesCandidate(row, candidate))
      const active = history.active.find(row => row.key === resultKey(candidate))
      const record = currentRecords.find(row => row.assessment.assessmentId === active?.assessmentId)
      if (record === undefined || !record.assessment.independent) { report.missing.push(fixtureId); continue }
      report.assessed++
      scores.push(record.assessment.scores)
      reviewKinds.add(record.assessment.evaluatorKind)
      if (record.assessment.scores.meaning < 4 || record.assessment.scores.terminology < 4 || record.assessment.scores.naturalness < 3) thresholdFailure = true
    }
    if (scores.length !== 0) {
      report.meanMeaning = scores.reduce((sum, value) => sum + value.meaning, 0) / scores.length
      report.meanTerminology = scores.reduce((sum, value) => sum + value.terminology, 0) / scores.length
      report.meanNaturalness = scores.reduce((sum, value) => sum + value.naturalness, 0) / scores.length
      report.status = 'human-reviewed'
      if (reviewKinds.has('agent')) report.status = 'agent-reviewed'
      if (reviewKinds.has('ai')) report.status = 'ai-provisional'
      thresholdFailure ||= !meetsNaturalnessMean(report.meanNaturalness)
    }
    if (thresholdFailure || report.unresolvedCriticalErrors > 0 || report.invalid.length > 0) report.linguisticGate = 'fail'
    else if (report.assessed === report.expected && report.missing.length === 0 && report.unsupported.length === 0) report.linguisticGate = 'pass'
    paths.push(report)
  }
  return { corpusVersion: corpus.corpusVersion, paths, linguisticGate: paths.some(path => path.linguisticGate === 'fail') ? 'fail' : paths.length > 0 && paths.every(path => path.linguisticGate === 'pass') ? 'pass' : 'not-evaluated' }
}
