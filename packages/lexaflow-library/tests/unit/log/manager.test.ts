import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { LogManager } from '../../../src/log/manager.js'
import type { TranslationLog } from '../../../src/log/manager.js'
import logSample from '../../fixtures/log-sample.json'

let tempDir: string
let logPath: string

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'lexaflow-log-test-'))
  logPath = join(tempDir, 'test-log.json')
})

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true })
})

describe('LogManager.read', () => {
  it('parses a valid log file', async () => {
    const { writeFile } = await import('node:fs/promises')
    await writeFile(logPath, JSON.stringify(logSample), 'utf-8')

    const manager = new LogManager(logPath)
    const log = await manager.read()

    expect(log.version).toBe(1)
    expect(log.generatedAt).toBe('2025-03-07T12:00:00Z')
    expect(log.entries['common::nav.home']).toBeDefined()
    expect(log.entries['common::nav.home'].targets.de.value).toBe('Startseite')
  })

  it('returns empty log for missing file', async () => {
    const manager = new LogManager(join(tempDir, 'nonexistent.json'))
    const log = await manager.read()

    expect(log.version).toBe(1)
    expect(Object.keys(log.entries)).toHaveLength(0)
  })

  it('returns empty log with warning for invalid JSON', async () => {
    const { writeFile } = await import('node:fs/promises')
    await writeFile(logPath, '{ broken json!!!', 'utf-8')

    const manager = new LogManager(logPath)
    const log = await manager.read()

    expect(log.version).toBe(1)
    expect(Object.keys(log.entries)).toHaveLength(0)
  })
})

describe('LogManager.write', () => {
  it('writes file with correct structure', async () => {
    const manager = new LogManager(logPath)
    const log: TranslationLog = {
      version: 1,
      generatedAt: '2025-01-01T00:00:00Z',
      entries: {},
    }

    await manager.write(log)

    const raw = await readFile(logPath, 'utf-8')
    const written = JSON.parse(raw) as TranslationLog
    expect(written.version).toBe(1)
    expect(written.generatedAt).not.toBe('2025-01-01T00:00:00Z') // updated on write
    expect(written.entries).toEqual({})
  })

  it('uses atomic write with temp file', async () => {
    const { access } = await import('node:fs/promises')

    const manager = new LogManager(logPath)
    const log: TranslationLog = {
      version: 1,
      generatedAt: '2025-01-01T00:00:00Z',
      entries: {},
    }

    await manager.write(log)

    // After successful write, target file exists and tmp does not
    const targetExists = await access(logPath).then(() => true, () => false)
    expect(targetExists).toBe(true)

    const tmpExists = await access(`${logPath}.tmp`).then(() => true, () => false)
    expect(tmpExists).toBe(false)

    // Verify the file was actually written (not empty)
    const content = await readFile(logPath, 'utf-8')
    const parsed = JSON.parse(content) as TranslationLog
    expect(parsed.version).toBe(1)
  })
})

describe('LogManager.update', () => {
  it('adds a new entry', async () => {
    const { writeFile } = await import('node:fs/promises')
    await writeFile(logPath, JSON.stringify(logSample), 'utf-8')

    const manager = new LogManager(logPath)
    await manager.read()
    await manager.update('nav.contact', 'common', 'abc123', {
      de: 'Kontakt',
      fr: 'Contact',
    })

    const entry = manager.getEntry('nav.contact', 'common')
    expect(entry).toBeDefined()
    expect(entry!.sourceHash).toBe('abc123')
    expect(entry!.targets.de.value).toBe('Kontakt')
    expect(entry!.targets.fr.value).toBe('Contact')
  })

  it('updates an existing entry', async () => {
    const { writeFile } = await import('node:fs/promises')
    await writeFile(logPath, JSON.stringify(logSample), 'utf-8')

    const manager = new LogManager(logPath)
    await manager.read()
    await manager.update('nav.home', 'common', 'newhash', {
      de: 'Neue Startseite',
    })

    const entry = manager.getEntry('nav.home', 'common')
    expect(entry).toBeDefined()
    expect(entry!.sourceHash).toBe('newhash')
    expect(entry!.targets.de.value).toBe('Neue Startseite')
  })
})

describe('LogManager.getEntry', () => {
  it('returns entry by composite key', async () => {
    const { writeFile } = await import('node:fs/promises')
    await writeFile(logPath, JSON.stringify(logSample), 'utf-8')

    const manager = new LogManager(logPath)
    await manager.read()
    const entry = manager.getEntry('nav.home', 'common')

    expect(entry).toBeDefined()
    expect(entry!.sourceHash).toBe('a1b2c3d4')
  })

  it('returns undefined for missing key', async () => {
    const { writeFile } = await import('node:fs/promises')
    await writeFile(logPath, JSON.stringify(logSample), 'utf-8')

    const manager = new LogManager(logPath)
    await manager.read()
    const entry = manager.getEntry('nonexistent', 'common')

    expect(entry).toBeUndefined()
  })
})

describe('LogManager.hasChanged', () => {
  it('returns true for different hash', async () => {
    const { writeFile } = await import('node:fs/promises')
    await writeFile(logPath, JSON.stringify(logSample), 'utf-8')

    const manager = new LogManager(logPath)
    await manager.read()

    expect(manager.hasChanged('nav.home', 'common', 'differenthash')).toBe(true)
  })

  it('returns false for same hash', async () => {
    const { writeFile } = await import('node:fs/promises')
    await writeFile(logPath, JSON.stringify(logSample), 'utf-8')

    const manager = new LogManager(logPath)
    await manager.read()

    expect(manager.hasChanged('nav.home', 'common', 'a1b2c3d4')).toBe(false)
  })
})

describe('Log key format', () => {
  it('uses namespace::key format', async () => {
    const manager = new LogManager(logPath)
    await manager.update('my.key', 'my-ns', 'hash123', { en: 'value' })

    const entry = manager.getEntry('my.key', 'my-ns')
    expect(entry).toBeDefined()

    // Verify the raw log has the composite key format
    const raw = await readFile(logPath, 'utf-8')
    const log = JSON.parse(raw) as TranslationLog
    expect(log.entries['my-ns::my.key']).toBeDefined()
  })
})
