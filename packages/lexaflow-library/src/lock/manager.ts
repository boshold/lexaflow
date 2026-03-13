import { readFile, writeFile, rename, unlink } from 'node:fs/promises'
import type { z } from 'zod'
import { TranslationLockSchema, TranslationLockV1Schema } from './schema.js'
import { compositeKey } from '../utils/composite-key.js'
import { hash } from './hasher.js'
import { createLogger } from '../utils/logger.js'

export type TranslationLock = z.infer<typeof TranslationLockSchema>
type LockEntry = TranslationLock['entries'][string]

const logger = createLogger('lock-manager')

function emptyLock(): TranslationLock {
  return {
    version: 2,
    generatedAt: new Date().toISOString(),
    entries: {},
  }
}

function migrateV1(v1: z.infer<typeof TranslationLockV1Schema>): TranslationLock {
  const entries: TranslationLock['entries'] = {}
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

export class LockManager {
  private lock: TranslationLock | undefined
  private readonly lockFilePath: string

  constructor(lockFilePath: string) {
    this.lockFilePath = lockFilePath
  }

  async read(): Promise<TranslationLock> {
    let raw: string
    try {
      raw = await readFile(this.lockFilePath, 'utf-8')
    } catch {
      this.lock = emptyLock()
      return this.lock
    }

    try {
      const parsed: unknown = JSON.parse(raw)

      // Try v2 first
      const v2Result = TranslationLockSchema.safeParse(parsed)
      if (v2Result.success) {
        this.lock = v2Result.data
        return this.lock
      }

      // Try v1 and migrate
      const v1Result = TranslationLockV1Schema.safeParse(parsed)
      if (v1Result.success) {
        logger.info('Migrating lock file from v1 to v2')
        this.lock = migrateV1(v1Result.data)
        return this.lock
      }

      throw v2Result.error
    } catch (error) {
      logger.warn('Invalid translation lock, treating as empty:', error)
      this.lock = emptyLock()
      return this.lock
    }
  }

  async write(lock: TranslationLock): Promise<void> {
    const updated: TranslationLock = {
      ...lock,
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
  }

  async update(
    key: string,
    namespace: string,
    sourceHash: string,
    translations: Record<string, string>,
  ): Promise<void> {
    if (!this.lock) {
      await this.read()
    }
    const ck = compositeKey(namespace, key)
    const existing = this.lock!.entries[ck]
    const existingTargets = existing?.targets ?? {}
    const merged: Record<string, string> = { ...existingTargets }
    for (const [locale, value] of Object.entries(translations)) {
      merged[locale] = hash(value)
    }

    this.lock!.entries[ck] = {
      sourceHash,
      translatedAt: new Date().toISOString(),
      targets: merged,
    }

    await this.write(this.lock!)
  }

  getEntry(key: string, namespace: string): LockEntry | undefined {
    if (!this.lock) return undefined
    return this.lock.entries[compositeKey(namespace, key)]
  }

  hasChanged(key: string, namespace: string, currentHash: string): boolean {
    const entry = this.getEntry(key, namespace)
    if (!entry) return true
    return entry.sourceHash !== currentHash
  }
}
