import type { TranslationLock } from '../lock/manager.js'
import { hash } from '../lock/hasher.js'
import type { LexaflowConfig } from '../types/config.js'
import type { TranslationEntry } from '../types/entry.js'
import { entryId } from '../utils/composite-key.js'
import { adoptLock } from './adopt.js'

/**
 * Target locales written by people (`handWrittenLocales`). Lexaflow fills values that are missing in
 * the output file and retranslates values whose source changed while the value still equals its
 * lock record. Everything else is kept: no drift retranslation, no count message rule, no `--force`,
 * no review.
 */
export function isHandWritten(config: Pick<LexaflowConfig, 'handWrittenLocales'>, locale: string): boolean {
  return config.handWrittenLocales?.includes(locale) === true
}

/** Whether a review (the `review` command or the review pass of `translate`) may send values of `locale` */
export function allowsReview(config: Pick<LexaflowConfig, 'handWrittenLocales'>, locale: string): boolean {
  return !isHandWritten(config, locale)
}

export interface HandWrittenWork {
  /** No value in the output file */
  missing: TranslationEntry[]
  /**
   * Source changed since the value was recorded (a changed source hash, or listed as `outdated` after another
   * locale moved the hash) and the value still equals the value recorded in the lock
   */
  outdated: TranslationEntry[]
  /** Values without a lock record, or edited by hand: kept and accepted as the lock baseline */
  baseline: TranslationEntry[]
}

/** Work of a hand-written locale, decided from the output file and the lock as they are now. */
export function handWrittenWork(
  entries: readonly TranslationEntry[],
  lock: TranslationLock,
  locale: string,
  outputs: ReadonlyMap<string, string>,
): HandWrittenWork {
  const work: HandWrittenWork = { missing: [], outdated: [], baseline: [] }
  for (const entry of entries) {
    const id = entryId(entry)
    const value = outputs.get(id)
    if (value === undefined) {
      work.missing.push(entry)
      continue
    }
    const lockEntry = lock.entries[id]
    if (lockEntry?.targets[locale] !== hash(value)) work.baseline.push(entry)
    else if (lockEntry.sourceHash !== hash(entry.value) || lockEntry.outdated?.includes(locale)) work.outdated.push(entry)
  }
  return work
}

/**
 * Accepts the `baseline` values the way `adopt` does (mutates `lock`): a hand edit gets the `adopted`
 * marker, and when the source hash moves the other locales' targets are cleared (hand-written ones are kept
 * as outdated). True when the lock changed.
 */
export function acceptHandWritten(
  config: Pick<LexaflowConfig, 'handWrittenLocales'>,
  lock: TranslationLock,
  locale: string,
  baseline: TranslationEntry[],
  outputs: ReadonlyMap<string, string>,
): boolean {
  if (baseline.length === 0) return false
  return adoptLock(new Map([[locale, baseline]]), lock, new Map([[locale, new Map(outputs)]]), config.handWrittenLocales).changed
}
