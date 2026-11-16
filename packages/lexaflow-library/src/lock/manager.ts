import { readFile, writeFile, rename, unlink } from 'node:fs/promises'
import { z } from 'zod'
import {
  TranslationLockSchema,
  TranslationLockV1Schema,
  TranslationLockV2Schema,
  TranslationLockV3Schema,
  TranslationLockV4Schema,
  TranslationLockV5Schema,
  TranslationLockV6Schema,
  LOCK_END_KEY,
  LOCK_VERSION,
} from './schema.js'
import { hash } from './hasher.js'
import { LockFileError } from '../core/errors.js'
import { createLogger } from '../utils/logger.js'
import { compareCodeUnits } from '../utils/compare.js'
import { reviewMemoryValueHash, withAcceptedChecks } from './review-memory.js'

export type TranslationLock = z.infer<typeof TranslationLockSchema>
export type LockEntry = TranslationLock['entries'][string]

type LockV1 = z.infer<typeof TranslationLockV1Schema>
type LockV2 = z.infer<typeof TranslationLockV2Schema>
type LockV3 = z.infer<typeof TranslationLockV3Schema>
type LockV4 = z.infer<typeof TranslationLockV4Schema>
type LockV5 = z.infer<typeof TranslationLockV5Schema>

const logger = createLogger('lock-manager')

const CONFLICT_MARKER = /^(?:<{7}|={7}|>{7}|\|{7})(?:\s|$)/m

/**
 * Targets kept when the source hash of `existing` moves to `sourceHash`: those of `handWritten` locales not in
 * `replaced`, with the list of locales that are now outdated. Same source: the targets and outdated list as they are.
 */
export function keptTargets(
  existing: LockEntry | undefined,
  sourceHash: string,
  replaced: ReadonlySet<string>,
  handWritten: readonly string[],
): { targets: Record<string, string>; outdated: string[] } {
  if (existing === undefined) return { targets: {}, outdated: [] }
  if (existing.sourceHash === sourceHash) {
    return { targets: existing.targets, outdated: (existing.outdated ?? []).filter(locale => !replaced.has(locale)) }
  }
  const targets = Object.fromEntries(Object.entries(existing.targets)
    .filter(([locale]) => handWritten.includes(locale) && !replaced.has(locale)))
  return { targets, outdated: Object.keys(targets) }
}

/**
 * New lock entry after translating some locales. A changed source hash invalidates
 * the targets, adopted markers, count markers and review memory of all other locales, so they get
 * retranslated; the targets of `handWritten` locales are kept and listed as `outdated` instead.
 * A retranslated locale keeps its review memory only when the new value equals the reviewed one.
 * `countLocales` are added to the count markers.
 */
export function withTranslations(
  existing: LockEntry | undefined,
  sourceHash: string,
  targetHashes: Record<string, string>,
  countLocales: readonly string[] = [],
  handWritten: readonly string[] = [],
): LockEntry {
  const sameSource = existing?.sourceHash === sourceHash
  const kept = keptTargets(existing, sourceHash, new Set(Object.keys(targetHashes)), handWritten)
  const targets = { ...kept.targets, ...targetHashes }
  const adopted = (sameSource ? existing.adopted ?? [] : []).filter(locale => !(locale in targetHashes))
  const count = [...new Set([...(sameSource ? existing.count ?? [] : []), ...countLocales])]
  const reviewed = Object.fromEntries(Object.entries(sameSource ? existing.reviewed ?? {} : {})
    .filter(([locale, memory]) => !(locale in targetHashes) || reviewMemoryValueHash(memory) === targetHashes[locale]))
  return {
    sourceHash,
    targets,
    ...(adopted.length > 0 ? { adopted } : {}),
    ...(count.length > 0 ? { count } : {}),
    ...(Object.keys(reviewed).length > 0 ? { reviewed } : {}),
    ...(kept.outdated.length > 0 ? { outdated: kept.outdated } : {}),
  }
}

/** Lock entry after the reviewer accepted `checks` for `value` in `locale` (see `withAcceptedChecks`). */
export function withReviewed(entry: LockEntry, locale: string, value: string, checks: Iterable<string>): LockEntry {
  const memory = withAcceptedChecks(entry.reviewed?.[locale], value, checks)
  if (memory === undefined) return entry
  return { ...entry, reviewed: { ...entry.reviewed, [locale]: memory } }
}

export function emptyLock(): TranslationLock {
  return { version: LOCK_VERSION, entries: {} }
}

function migrateV5(v5: LockV5): TranslationLock {
  return { version: LOCK_VERSION, entries: v5.entries }
}

function migrateV1(v1: LockV1): LockV2 {
  const entries: LockV2['entries'] = {}
  for (const [key, entry] of Object.entries(v1.entries)) {
    const targets: Record<string, string> = {}
    for (const [locale, target] of Object.entries(entry.targets)) {
      targets[locale] = target.hash.slice(0, 12)
    }
    entries[key] = {
      sourceHash: entry.sourceHash.slice(0, 12),
      translatedAt: entry.translatedAt,
      targets,
    }
  }
  return { version: 2, generatedAt: v1.generatedAt, entries }
}

function migrateV2(v2: LockV2): LockV3 {
  return {
    version: 3,
    generatedAt: v2.generatedAt,
    entries: Object.fromEntries(
      Object.entries(v2.entries).map(([key, entry]) => [`${key}::::`, entry]),
    ),
  }
}

function migrateV4(v4: LockV4): LockV5 {
  return { version: 5, entries: v4.entries }
}

function migrateV3(v3: LockV3): LockV4 {
  return {
    version: 4,
    entries: Object.fromEntries(
      Object.entries(v3.entries).map(([key, entry]) => [key, { sourceHash: entry.sourceHash, targets: entry.targets }]),
    ),
  }
}

function sortedRecord(record: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(record).sort(([a], [b]) => compareCodeUnits(a, b)))
}

/**
 * Deterministic layout: entries sorted by id in code-unit order, one line per entry,
 * trailing newline. Equal locks always give equal bytes. A fixed last line
 * (`"~": null`) gives every entry line a trailing comma, so adding an entry never
 * changes another line. `lock merge-driver` merges branches per entry.
 */
export function serializeLock(lock: TranslationLock): string {
  const ids = Object.keys(lock.entries).sort(compareCodeUnits)
  const lines = ids.map((id) => {
    const entry = lock.entries[id]!
    const markers = (locales: readonly string[] | undefined): string[] =>
      [...new Set(locales ?? [])].filter(locale => locale in entry.targets).sort(compareCodeUnits)
    const adopted = markers(entry.adopted)
    const count = markers(entry.count)
    const outdated = markers(entry.outdated)
    const reviewed = sortedRecord(Object.fromEntries(Object.entries(entry.reviewed ?? {}).filter(([locale]) => locale in entry.targets)))
    const value: LockEntry = {
      sourceHash: entry.sourceHash,
      targets: sortedRecord(entry.targets),
      ...(adopted.length > 0 ? { adopted } : {}),
      ...(count.length > 0 ? { count } : {}),
      ...(Object.keys(reviewed).length > 0 ? { reviewed } : {}),
      ...(outdated.length > 0 ? { outdated } : {}),
    }
    return `    ${JSON.stringify(id)}: ${JSON.stringify(value)}`
  })
  const entries = lines.length > 0 ? `{\n${lines.map(line => `${line},\n`).join('')}    ${JSON.stringify(LOCK_END_KEY)}: null\n  }` : '{}'
  return `{\n  "version": ${LOCK_VERSION},\n  "entries": ${entries}\n}\n`
}

/** Parses lock file content of any version into the current version. */
export function parseLock(raw: string, lockFilePath: string): { lock: TranslationLock; migratedFrom?: number } {
  const marker = CONFLICT_MARKER.exec(raw)
  if (marker) {
    const line = raw.slice(0, marker.index).split('\n').length
    throw new LockFileError(
      `Lock file ${lockFilePath} contains unresolved merge conflict markers (line ${line}). Resolve the conflict, or rerun with --reset-lock to start from an empty lock.`,
    )
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new LockFileError(
      `Lock file ${lockFilePath} is not valid JSON (${reason}). Fix or delete it, or rerun with --reset-lock to start from an empty lock.`,
    )
  }

  const version = z.looseObject({ version: z.number() }).safeParse(parsed)
  if (version.success && version.data.version > LOCK_VERSION) {
    throw new LockFileError(
      `Lock file ${lockFilePath} has version ${version.data.version}, but this Lexaflow reads lock versions up to ${LOCK_VERSION}. Upgrade Lexaflow to the version that wrote this lock; do not delete or reset it.`,
    )
  }

  const current = TranslationLockSchema.safeParse(parsed)
  if (current.success) return { lock: current.data }

  const v6 = TranslationLockV6Schema.safeParse(parsed)
  if (v6.success) return { lock: { version: LOCK_VERSION, entries: v6.data.entries }, migratedFrom: 6 }

  const v5 = TranslationLockV5Schema.safeParse(parsed)
  if (v5.success) return { lock: migrateV5(v5.data), migratedFrom: 5 }

  const v4 = TranslationLockV4Schema.safeParse(parsed)
  if (v4.success) return { lock: migrateV5(migrateV4(v4.data)), migratedFrom: 4 }

  const v3 = TranslationLockV3Schema.safeParse(parsed)
  if (v3.success) return { lock: migrateV5(migrateV4(migrateV3(v3.data))), migratedFrom: 3 }

  const v2 = TranslationLockV2Schema.safeParse(parsed)
  if (v2.success) return { lock: migrateV5(migrateV4(migrateV3(migrateV2(v2.data)))), migratedFrom: 2 }

  const v1 = TranslationLockV1Schema.safeParse(parsed)
  if (v1.success) return { lock: migrateV5(migrateV4(migrateV3(migrateV2(migrateV1(v1.data))))), migratedFrom: 1 }

  const issue = current.error.issues[0]
  const where = issue && issue.path.length > 0 ? ` at ${issue.path.join('.')}` : ''
  throw new LockFileError(
    `Lock file ${lockFilePath} is not a valid lock${where}: ${issue?.message ?? 'unknown format'}. Fix or delete it, or rerun with --reset-lock to start from an empty lock.`,
  )
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

export interface LockManagerOptions {
  /** Ignore the existing lock file and start from an empty lock */
  reset?: boolean
}

export class LockManager {
  private lock: TranslationLock | undefined
  private migrationPending = false
  /** Content of the file as last read or written; undefined when there is no file */
  private onDisk: string | undefined
  private readonly lockFilePath: string
  private readonly reset: boolean

  constructor(lockFilePath: string, options: LockManagerOptions = {}) {
    this.lockFilePath = lockFilePath
    this.reset = options.reset ?? false
  }

  async read(): Promise<TranslationLock> {
    this.migrationPending = false
    let raw: string
    try {
      raw = await readFile(this.lockFilePath, 'utf-8')
    } catch (error) {
      if (!isMissingFile(error)) {
        const reason = error instanceof Error ? error.message : String(error)
        throw new LockFileError(`Cannot read lock file ${this.lockFilePath}: ${reason}`)
      }
      this.onDisk = undefined
      this.lock = emptyLock()
      return this.lock
    }
    this.onDisk = raw

    if (this.reset) {
      logger.info(`Ignoring existing lock file ${this.lockFilePath} (--reset-lock)`)
      this.lock = emptyLock()
      this.migrationPending = true
      return this.lock
    }

    const { lock, migratedFrom } = parseLock(raw, this.lockFilePath)
    if (migratedFrom !== undefined) {
      logger.info(`Migrating lock file from v${migratedFrom} to v${LOCK_VERSION}`)
      this.migrationPending = true
    }
    this.lock = lock
    return this.lock
  }

  /** Writes the lock in its deterministic layout; skips the write when the bytes would not change. */
  async write(lock: TranslationLock): Promise<void> {
    const content = serializeLock(lock)
    this.lock = lock
    this.migrationPending = false
    if (content === this.onDisk) return

    const tmpPath = `${this.lockFilePath}.tmp`
    try {
      await writeFile(tmpPath, content, 'utf-8')
      await rename(tmpPath, this.lockFilePath)
    } catch (error) {
      try {
        await unlink(tmpPath)
      } catch {
        // tmp file may not exist, ignore
      }
      throw error
    }
    this.onDisk = content
  }

  hasPendingMigration(): boolean {
    return this.migrationPending
  }

  async update(
    id: string,
    sourceHash: string,
    translations: Record<string, string>,
  ): Promise<void> {
    const lock = this.lock ?? await this.read()
    const targetHashes = Object.fromEntries(
      Object.entries(translations).map(([locale, value]) => [locale, hash(value)]),
    )
    lock.entries[id] = withTranslations(lock.entries[id], sourceHash, targetHashes)

    await this.write(lock)
  }

  getEntry(id: string): LockEntry | undefined {
    if (!this.lock) return undefined
    return this.lock.entries[id]
  }

  hasChanged(id: string, currentHash: string): boolean {
    const entry = this.getEntry(id)
    if (!entry) return true
    return entry.sourceHash !== currentHash
  }
}
