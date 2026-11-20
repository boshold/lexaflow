export const QA_CHECKS = [
  'placeholders',
  'literal',
  'pipe-plurals',
  'plural-forms',
  'max-length',
  'empty',
  'glossary',
  'unchanged',
  'length',
  'capitalization',
  'encoding',
  'script',
  'alphabet',
  'leftover',
  'inconsistent',
  'quotes',
  'invisible',
  'uxxxx',
  'control',
  'entity',
  'artefact',
  'duplicate',
  'truncation',
] as const

export type QaCheck = typeof QA_CHECKS[number]
/** `info` findings are shown but never fail a run */
export type QaSeverity = 'error' | 'warning' | 'info'

export type QaSeverityLevel = QaSeverity | 'off'

/** A list for every target locale, or `'*'` for every locale plus lists per target locale */
export type LocaleList = string[] | Record<string, string[]>

export interface QaConfig {
  /** Allowed target/source length ratio; default 0.3 to 3, for sources of 10 or more characters */
  lengthRatio?: { min: number; max: number }
  /** Source values that may stay unchanged (brand names, codes) */
  unchangedAllowlist?: LocaleList
  /** `leftover` check: shortest source word (default 5 letters) and words never reported */
  leftover?: { minLength?: number; ignore?: LocaleList }
  /**
   * `unchanged` check: share of the other target locales (at least 3 with a value) that keep the value too,
   * from which an unchanged value counts as an international word and is reported as `info` (default 0.5; 1 turns it off)
   */
  unchanged?: { internationalShare?: number }
  /** `inconsistent` check: how often the majority translation of a source must occur (default 3) */
  inconsistent?: { minOccurrences?: number }
  /** `plural-forms` check: a form shorter than this share of the longest form of the value is reported (default 0.4) */
  pluralForms?: { minLengthRatio?: number }
  /** `script` check: words and letters that are not reported; a foreign letter inside any entry is allowed, also when a value is written */
  script?: { allow?: LocaleList }
  /** `alphabet` check: words and letters that are not reported (names, loanwords) */
  alphabet?: { allow?: LocaleList }
  /** Severity per check, or per target locale with `'*'` for the others; `off` disables it */
  severity?: Partial<Record<QaCheck, QaSeverityLevel | Record<string, QaSeverityLevel>>>
}

export interface QaFinding {
  locale: string
  namespace: string
  key: string
  /** Opaque runtime group id */
  id: string
  pluralForm?: string
  contextVariant?: string
  check: QaCheck
  severity: QaSeverity
  message: string
  /** `leftover` findings: the source-language words, as written in the output */
  words?: string[]
  source: string
  target: string
  /** A warning or info the reviewer accepted for this value and these checks (review memory); never an error */
  reviewed?: true
}

/** A source-language word behind `leftover` findings; inflected forms count as one word */
export interface LeftoverWordCount {
  /** First form seen */
  word: string
  findings: number
  locales: string[]
}

export interface QaOptions {
  /** Target locales; default all */
  locales?: string[]
  /** Key glob */
  keys?: string
  /**
   * Git ref: `newFindings` keeps only findings whose value is new or changed since that ref.
   * Every value is still checked.
   */
  since?: string
}

export interface QaResult {
  diagnostics: import('./group-engine.js').GroupDiagnostic[]
  findings: QaFinding[]
  /** Values compared per locale */
  checked: Record<string, number>
  /** Source entries without an output value per locale */
  missing: Record<string, number>
  /** Findings not marked `reviewed`, by severity */
  errors: number
  warnings: number
  infos: number
  /** Findings marked `reviewed` (accepted by review) */
  reviewed: number
  /** With `since`: the ref */
  since?: string
  /** With `since`: findings whose output value did not exist at the ref or differs from it */
  newFindings?: QaFinding[]
}
