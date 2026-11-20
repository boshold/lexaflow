import type { GroupDiagnostic } from '../types/group-engine.js'

/** The documented migration path: an unreadable lock is replaced and every recorded state is lost. */
export function unreadableLockReplaced(lockFile: string, targetLocales: readonly string[], selected: readonly string[]): GroupDiagnostic {
  const unrecorded = targetLocales.filter(locale => !selected.includes(locale))
  return { code: 'LOCK_REPLACED', file: lockFile, severity: 'warning',
    message: `Unreadable lock replaced: all recorded target states were discarded; rebuilt ${selected.join(', ')}`
      + (unrecorded.length ? `; ${unrecorded.join(', ')} now have no recorded state` : '') }
}
