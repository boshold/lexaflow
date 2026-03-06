import { readFile, writeFile, rename, unlink } from 'node:fs/promises'
import type { z } from 'zod'
import { TranslationLogSchema } from './schema.js'
import { hash } from './hasher.js'
import { createLogger } from '../utils/logger.js'

export type TranslationLog = z.infer<typeof TranslationLogSchema>
type LogEntry = TranslationLog['entries'][string]

const logger = createLogger('log-manager')

function emptyLog(): TranslationLog {
  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    entries: {},
  }
}

function logKey(namespace: string, key: string): string {
  return `${namespace}::${key}`
}

export class LogManager {
  private log: TranslationLog | undefined
  private readonly logFilePath: string

  constructor(logFilePath: string) {
    this.logFilePath = logFilePath
  }

  async read(): Promise<TranslationLog> {
    let raw: string
    try {
      raw = await readFile(this.logFilePath, 'utf-8')
    } catch {
      this.log = emptyLog()
      return this.log
    }

    try {
      const parsed: unknown = JSON.parse(raw)
      this.log = TranslationLogSchema.parse(parsed)
      return this.log
    } catch (error) {
      logger.warn('Invalid translation log, treating as empty:', error)
      this.log = emptyLog()
      return this.log
    }
  }

  async write(log: TranslationLog): Promise<void> {
    const updated: TranslationLog = {
      ...log,
      generatedAt: new Date().toISOString(),
    }
    const tmpPath = `${this.logFilePath}.tmp`
    const content = JSON.stringify(updated, null, 2)

    try {
      await writeFile(tmpPath, content, 'utf-8')
      await rename(tmpPath, this.logFilePath)
    } catch (error) {
      try {
        await unlink(tmpPath)
      } catch {
        // tmp file may not exist, ignore
      }
      throw error
    }

    this.log = updated
  }

  async update(
    key: string,
    namespace: string,
    sourceHash: string,
    translations: Record<string, string>,
  ): Promise<void> {
    if (!this.log) {
      await this.read()
    }
    const compositeKey = logKey(namespace, key)
    const targets: Record<string, { hash: string; value: string }> = {}
    for (const [locale, value] of Object.entries(translations)) {
      targets[locale] = { hash: hash(value), value }
    }

    this.log!.entries[compositeKey] = {
      sourceHash,
      translatedAt: new Date().toISOString(),
      targets,
    }

    await this.write(this.log!)
  }

  getEntry(key: string, namespace: string): LogEntry | undefined {
    if (!this.log) return undefined
    return this.log.entries[logKey(namespace, key)]
  }

  hasChanged(key: string, namespace: string, currentHash: string): boolean {
    const entry = this.getEntry(key, namespace)
    if (!entry) return true
    return entry.sourceHash !== currentHash
  }
}
