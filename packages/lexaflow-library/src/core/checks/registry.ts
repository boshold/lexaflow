import { filterGlossary } from '../../adapters/ai/glossary.js'
import type { QaCheck, QaConfig, QaSeverity } from '../../types/qa.js'
import { alphabetIssues } from '../alphabet.js'
import type { OtherTranslation } from '../consistency.js'
import { isExactEcho } from '../echo.js'
import { misDecoded, misDecodedFinding } from '../encoding.js'
import { invisibleCharacters } from '../invisible.js'
import { localeListFor, severityFor } from '../locale-list.js'
import { strayQuote } from '../quotes.js'
import { foreignScriptLetters, scriptIssues } from '../script.js'
import { containsInflected } from '../term-patterns.js'
import { answerArtefact, controlCharacters, duplication, entityDamage, escapedUnicode, truncation, type Detection } from './detectors.js'

export type CheckStage = 'admission' | 'gate' | 'qa'
/** `retry`: send back to the model; `block`: refuse the write; `report`: a qa finding; `off`: not run */
export type CheckDisposition = 'retry' | 'block' | 'report' | 'off'
export type Certainty = 'certain' | 'likely'

export const DEFAULT_LENGTH_RATIO = { min: 0.3, max: 3 }
export const DEFAULT_INTERNATIONAL_SHARE = 0.5
const MIN_OTHER_LOCALES = 3
export const MIN_LENGTH_FOR_RATIO = 10

export interface PreparedText {
  /** Value as checked for raw-character checks (invisible; encoding at qa) */
  raw: string
  /** Text without placeholders, literals, links and markup */
  plain: string
  /** First letter when the value starts with a word */
  leadingLetter?: string
}

/** Evidence for an unchanged value, computed only for unchanged values */
export interface UnchangedEvidence {
  sameSource?: () => OtherTranslation | undefined
  otherLocales?: () => { unchanged: number; total: number }
}

export interface CheckInput {
  source: PreparedText
  target: PreparedText
  targetLocale: string
  qa: QaConfig
  glossary?: Record<string, Record<string, string>>
  /** Source as written in the source file, for `unchangedAllowlist` */
  rawSource?: string
  evidence?: UnchangedEvidence
}

export interface CheckHit {
  check: QaCheck
  certainty: Certainty
  /** qa message */
  message: string
  /** Instruction for the model when the hit is sent back as retry feedback */
  retryHint: string
  severity?: QaSeverity
}

export interface StageHit extends CheckHit {
  disposition: Exclude<CheckDisposition, 'off'>
  /** `<check>: <message>; <retryHint>`, fit as model feedback */
  reason: string
}

export interface CheckDefinition {
  id: QaCheck
  stages: Partial<Record<CheckStage, Record<Certainty, CheckDisposition>>>
  run(input: CheckInput, stage: CheckStage, earlier: readonly CheckHit[]): CheckHit[]
}

const QA_ONLY = { qa: { certain: 'report', likely: 'report' } } as const
const WRITE_GUARD = {
  admission: { certain: 'retry', likely: 'off' },
  gate: { certain: 'block', likely: 'off' },
  qa: { certain: 'report', likely: 'report' },
} as const
const ADMISSION_AND_QA = {
  admission: { certain: 'retry', likely: 'retry' },
  qa: { certain: 'report', likely: 'report' },
} as const

/** New detectors: a certain hit is retried at admission, a likely one only reported until the corpus shows its rate */
const DETECTOR = {
  admission: { certain: 'retry', likely: 'off' },
  qa: { certain: 'report', likely: 'report' },
} as const

function detector(id: QaCheck, retryHint: string, detect: (input: CheckInput) => Detection | undefined): CheckDefinition {
  return {
    id, stages: DETECTOR,
    run(input) {
      const found = detect(input)
      return found === undefined ? [] : [hit(id, found.message, retryHint, found.certainty)]
    },
  }
}

function hit(check: QaCheck, message: string, retryHint: string, certainty: Certainty = 'certain', severity?: QaSeverity): CheckHit {
  return { check, certainty, message, retryHint, ...(severity === undefined ? {} : { severity }) }
}

function letterCase(letter: string): 'upper' | 'lower' | undefined {
  if (letter.toUpperCase() === letter.toLowerCase()) return undefined
  return letter === letter.toUpperCase() ? 'upper' : 'lower'
}

function unchangedHit(qa: QaConfig, evidence: UnchangedEvidence | undefined): CheckHit {
  const hint = 'translate the text unless it is identical in the target language'
  const elsewhere = evidence?.sameSource?.()
  if (elsewhere) return hit('unchanged', `same as the source; the same source is translated as "${elsewhere.translation}" in ${elsewhere.count} other values`, hint)
  const share = qa.unchanged?.internationalShare ?? DEFAULT_INTERNATIONAL_SHARE
  const others = share < 1 ? evidence?.otherLocales?.() : undefined
  if (others && others.total >= MIN_OTHER_LOCALES && others.unchanged / others.total >= share) {
    return hit('unchanged', `same as the source (also in ${others.unchanged} of ${others.total} other locales)`, hint, 'certain', 'info')
  }
  return hit('unchanged', 'same as the source', hint)
}

/** Every text check, in report order. Structural checks (tokens, forms, syntax) live in the gate and qa. */
export const CHECKS: readonly CheckDefinition[] = [
  {
    id: 'glossary', stages: QA_ONLY,
    run({ source, target, targetLocale, glossary }) {
      const terms = filterGlossary(glossary ?? {}, targetLocale, [source.plain])
      const absent = Object.entries(terms).filter(([, translation]) => !containsInflected(target.plain, translation, targetLocale))
      return absent.length === 0 ? [] : [hit('glossary', absent.map(([term, translation]) => `"${term}" should be "${translation}"`).join('; '), 'use the glossary terms')]
    },
  },
  {
    id: 'unchanged', stages: QA_ONLY,
    run({ source, target, targetLocale, qa, rawSource, evidence }) {
      const allowlist = localeListFor(qa.unchangedAllowlist, targetLocale)
      if (!isExactEcho(source.plain, target.plain) || allowlist.includes(rawSource ?? source.raw) || severityFor(qa, 'unchanged', targetLocale) === 'off') return []
      return [unchangedHit(qa, evidence)]
    },
  },
  {
    id: 'length', stages: QA_ONLY,
    run({ source, target, qa }) {
      const sourceLength = source.plain.trim().length
      if (sourceLength < MIN_LENGTH_FOR_RATIO) return []
      const ratio = target.plain.trim().length / sourceLength
      const { min, max } = qa.lengthRatio ?? DEFAULT_LENGTH_RATIO
      return ratio < min || ratio > max ? [hit('length', `length ratio ${ratio.toFixed(2)} outside ${min} to ${max}`, 'translate the whole text and nothing more')] : []
    },
  },
  {
    id: 'capitalization', stages: QA_ONLY,
    run({ source, target }) {
      if (source.leadingLetter === undefined || target.leadingLetter === undefined) return []
      const expected = letterCase(source.leadingLetter)
      const actual = letterCase(target.leadingLetter)
      return expected !== undefined && actual !== undefined && expected !== actual
        ? [hit('capitalization', `starts with ${actual} case, the source with ${expected} case`, `start with ${expected} case like the source`)]
        : []
    },
  },
  {
    id: 'encoding', stages: WRITE_GUARD,
    run({ source, target, targetLocale }, stage) {
      // qa reads the stored value; write guards read the text without tokens
      const text = stage === 'qa' ? target.raw : target.plain
      const garbled = misDecodedFinding(text, targetLocale)
      if (garbled === undefined || misDecoded(stage === 'qa' ? source.raw : source.plain, targetLocale) !== undefined) return []
      return [hit('encoding', `mis-decoded characters "${garbled.text}"`, 'write every character as proper Unicode text', garbled.certain ? 'certain' : 'likely')]
    },
  },
  {
    id: 'quotes', stages: ADMISSION_AND_QA,
    run({ source, target }) {
      const stray = strayQuote(source.plain, target.plain)
      return stray === undefined ? [] : [hit('quotes', stray, 'keep double quotes in pairs and add none the source does not have')]
    },
  },
  {
    id: 'invisible', stages: ADMISSION_AND_QA,
    run({ source, target, targetLocale }) {
      const invisible = invisibleCharacters(source.raw, target.raw, targetLocale)
      return invisible === undefined ? [] : [hit('invisible', invisible, 'write no zero-width characters')]
    },
  },
  {
    id: 'script', stages: WRITE_GUARD,
    run({ source, target, targetLocale, qa }, stage) {
      const allow = localeListFor(qa.script?.allow, targetLocale)
      const hint = `write the text in the script of ${targetLocale}`
      if (stage === 'qa') {
        const issues = scriptIssues(source.plain, target.plain, targetLocale, allow)
        return issues.length === 0 ? [] : [hit('script', issues.join('; '), hint)]
      }
      const foreign = foreignScriptLetters(source.plain, target.plain, targetLocale, allow)
      return foreign.length === 0 ? [] : [hit('script', `letters of a script ${targetLocale} does not use (${foreign.join(' ')})`, hint)]
    },
  },
  {
    id: 'alphabet', stages: QA_ONLY,
    run({ source, target, targetLocale, qa }, _stage, earlier) {
      // A mis-decoded value has letters outside the alphabet too; one finding is enough
      if (earlier.some(item => item.check === 'encoding') && severityFor(qa, 'encoding', targetLocale) !== 'off') return []
      const outside = alphabetIssues(source.plain, target.plain, targetLocale, localeListFor(qa.alphabet?.allow, targetLocale))
      return outside.length === 0 ? [] : [hit('alphabet', outside.join('; '), `write only letters of the ${targetLocale} alphabet`)]
    },
  },
  detector('uxxxx', 'write the character itself, not a \\u escape', ({ source, target }) => escapedUnicode(source.plain, target.plain)),
  detector('control', 'write no control characters, escape sequences or doubled spaces the source does not have',
    ({ source, target }) => controlCharacters(source.plain, target.plain, source.raw, target.raw)),
  detector('entity', 'write characters as plain text, not as HTML entities', ({ source, target }) => entityDamage(source.plain, target.plain)),
  detector('artefact', 'return only the translated text, without formatting, labels, quotes or notes', ({ source, target }) => answerArtefact(source.plain, target.plain)),
  detector('duplicate', 'write each part of the text once', ({ source, target }) => duplication(source.plain, target.plain)),
  detector('truncation', 'translate the whole text', ({ source, target }) => truncation(source.plain, target.plain)),
]

export interface RunOptions {
  /** Checks to run; default: every check not set to `off` in `qa.severity` (write stages) or every check (qa) */
  enabled?: (check: QaCheck) => boolean
}

/** Runs the checks of one stage; hits whose disposition is `off` are dropped. */
export function runChecks(stage: CheckStage, input: CheckInput, options: RunOptions = {}): StageHit[] {
  const enabled = options.enabled ?? (stage === 'qa' ? () => true : (check: QaCheck) => severityFor(input.qa, check, input.targetLocale) !== 'off')
  const hits: StageHit[] = []
  const all: CheckHit[] = []
  for (const check of CHECKS) {
    const dispositions = check.stages[stage]
    if (!dispositions || !enabled(check.id)) continue
    for (const found of check.run(input, stage, all)) {
      all.push(found)
      const disposition = dispositions[found.certainty]
      if (disposition !== 'off') hits.push({ ...found, disposition, reason: `${found.check}: ${found.message}; ${found.retryHint}` })
    }
  }
  return hits
}
