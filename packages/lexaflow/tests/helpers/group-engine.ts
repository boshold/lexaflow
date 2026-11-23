import { vi } from 'vitest'
import type { AdoptResult, LexaflowEngine, QaResult, ReviewRunResult, StatusResult, TranslateOptions, TranslateResult } from '@bosdev/lexaflow-library'

export function translationResult(patch: Partial<TranslateResult> = {}): TranslateResult {
  return { translated: 0, pending: 0, skipped: 0, failed: 0, errors: [], duration: 0, toTranslate: 0, protected: 0, untracked: 0, invalid: 0, sourceFilesWritten: 0, diagnostics: [], ...patch }
}
export function qaResult(patch: Partial<QaResult> = {}): QaResult {
  return { findings: [], checked: {}, missing: {}, errors: 0, warnings: 0, infos: 0, reviewed: 0, diagnostics: [], ...patch }
}
export function reviewResult(patch: Partial<ReviewRunResult> = {}): ReviewRunResult {
  return { locales: [], correctedIds: {}, duration: 0, ...patch }
}
export function statusResult(patch: Partial<StatusResult> = {}): StatusResult {
  return { totalKeys: 0, locales: [], diagnostics: [], ...patch }
}
export function adoptResult(patch: Partial<AdoptResult> = {}): AdoptResult {
  return { locales: [], cleared: 0, written: false, invalid: 0, diagnostics: [], ...patch }
}
export function createFakeGroupEngine(overrides: Partial<LexaflowEngine> = {}): LexaflowEngine {
  return {
    translate: vi.fn(async (_options?: TranslateOptions) => translationResult()),
    validate: vi.fn(async () => ({ errors: [], warnings: [], isValid: true })),
    status: vi.fn(async () => statusResult()),
    qa: vi.fn(async () => qaResult()),
    review: vi.fn(async () => reviewResult()),
    adopt: vi.fn(async () => adoptResult()),
    suggestGlossary: vi.fn(async () => ({ terms: [], glossary: {}, added: {}, pending: 0, errors: [], warnings: [] })),
    mergeLocks: vi.fn(async () => ({ added: 0, unchanged: 0, conflicts: [], written: false })),
    watch: vi.fn(async () => ({ closed: Promise.resolve(), stop: vi.fn(async () => {}) })),
    stopWatch: vi.fn(async () => {}),
    ...overrides,
  }
}
