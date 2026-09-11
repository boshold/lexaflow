import { readFile, writeFile, rename, unlink } from 'node:fs/promises'
import type { z } from 'zod'
import { TranslationLockSchema, TranslationLockV1Schema, TranslationLockV2Schema } from './schema.js'
import { hash } from './hasher.js'
import { createLogger } from '../utils/logger.js'

export type TranslationLock = z.infer<typeof TranslationLockSchema>
type LockEntry = TranslationLock['entries'][string]

const logger = createLogger('lock-manager')

function emptyLock(): TranslationLock {
  return {
    version: 3,
    generatedAt: new Date().toISOString(),
    entries: {},
  }
}

function migrateV1(v1: z.infer<typeof TranslationLockV1Schema>): z.infer<typeof TranslationLockV2Schema> {
  const entries: z.infer<typeof TranslationLockV2Schema>['entries'] = {}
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

function migrateV2(v2: z.infer<typeof TranslationLockV2Schema>): TranslationLock {
  return {
    version: 3,
    generatedAt: v2.generatedAt,
    entries: Object.fromEntries(
      Object.entries(v2.entries).map(([key, entry]) => [`${key}::::`, entry]),
    ),
  }
}

export class LockManager {
  private lock: TranslationLock | undefined
  private migrationPending = false
  private readonly lockFilePath: string

  constructor(lockFilePath: string) {
    this.lockFilePath = lockFilePath
  }

  async read(): Promise<TranslationLock> {
    this.migrationPending = false
    let raw: string
    try {
      raw = await readFile(this.lockFilePath, 'utf-8')
    } catch {
      this.lock = emptyLock()
      return this.lock
    }

    try {
      const parsed: unknown = JSON.parse(raw)

      const v3Result = TranslationLockSchema.safeParse(parsed)
      if (v3Result.success) {
        this.lock = v3Result.data
        return this.lock
      }

      const v2Result = TranslationLockV2Schema.safeParse(parsed)
      if (v2Result.success) {
        logger.info('Migrating lock file from v2 to v3')
        this.lock = migrateV2(v2Result.data)
        this.migrationPending = true
        return this.lock
      }

      const v1Result = TranslationLockV1Schema.safeParse(parsed)
      if (v1Result.success) {
        logger.info('Migrating lock file from v1 to v3')
        this.lock = migrateV2(migrateV1(v1Result.data))
        this.migrationPending = true
        return this.lock
      }

      throw v3Result.error
    } catch (error) {
      logger.warn('Invalid translation lock, treating as empty:', error)
      this.lock = emptyLock()
      return this.lock
    }
  }

  async write(lock: TranslationLock): Promise<void> {
    const updated: TranslationLock = {
      ...lock,
      version: 3,
      generatedAt: new Date().toISOString(),
    }
    const tmpPath = `${this.lockFilePath}.tmp`
    const content = JSON.stringify(updated, null, 2)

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

    this.lock = updated
    this.migrationPending = false
  }

  hasPendingMigration(): boolean {
    return this.migrationPending
  }

  async update(
    id: string,
    sourceHash: string,
    translations: Record<string, string>,
  ): Promise<void> {
    if (!this.lock) {
      await this.read()
    }
    const existing = this.lock!.entries[id]
    const existingTargets = existing?.targets ?? {}
    const merged: Record<string, string> = { ...existingTargets }
    for (const [locale, value] of Object.entries(translations)) {
      merged[locale] = hash(value)
    }

    this.lock!.entries[id] = {
      sourceHash,
      translatedAt: new Date().toISOString(),
      targets: merged,
    }

    await this.write(this.lock!)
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
