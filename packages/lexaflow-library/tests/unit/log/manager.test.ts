import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { LockManager } from '../../../src/lock/manager.js'
import type { TranslationLock } from '../../../src/lock/manager.js'
import lockSample from '../../fixtures/log-sample.json'

let tempDir: string
let lockPath: string

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'lexaflow-log-test-'))
  lockPath = join(tempDir, 'test-lock.json')
})

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true })
})

describe('LockManager.read', () => {
  it('parses a valid lock file', async () => {
    const { writeFile } = await import('node:fs/promises')
    await writeFile(lockPath, JSON.stringify(lockSample), 'utf-8')

    const manager = new LockManager(lockPath)
    const lock = await manager.read()

    expect(lock.version).toBe(3)
    expect(lock.generatedAt).toBe('2025-03-07T12:00:00Z')
    expect(lock.entries['common::nav.home::::']).toBeDefined()
    expect(lock.entries['common::nav.home::::']!.targets).toHaveProperty('de')
  })

  it('returns empty lock for missing file', async () => {
    const manager = new LockManager(join(tempDir, 'nonexistent.json'))
    const lock = await manager.read()

    expect(lock.version).toBe(3)
    expect(Object.keys(lock.entries)).toHaveLength(0)
  })

  it('returns empty lock with warning for invalid JSON', async () => {
    const { writeFile } = await import('node:fs/promises')
    await writeFile(lockPath, '{ broken json!!!', 'utf-8')

    const manager = new LockManager(lockPath)
    const lock = await manager.read()

    expect(lock.version).toBe(3)
    expect(Object.keys(lock.entries)).toHaveLength(0)
  })

  it('migrates v1 lock through v2 to v3', async () => {
    const { writeFile } = await import('node:fs/promises')
    const v1Lock = {
      version: 1,
      generatedAt: '2025-03-07T12:00:00Z',
      entries: {
        'common::nav.home': {
          sourceHash: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2',
          translatedAt: '2025-03-07T12:00:00Z',
          targets: {
            de: { hash: 'x1y2z3', value: 'Startseite' },
            fr: { hash: 'a1b2c3', value: 'Accueil' },
          },
        },
      },
    }
    await writeFile(lockPath, JSON.stringify(v1Lock), 'utf-8')

    const manager = new LockManager(lockPath)
    const lock = await manager.read()

    expect(lock.version).toBe(3)
    expect(lock.entries['common::nav.home::::']!.targets).toEqual({ de: 'x1y2z3', fr: 'a1b2c3' })
    expect(lock.entries['common::nav.home::::']!.sourceHash).toBe('a1b2c3d4e5f6')
  })

  it('migrates v2 entries to no-form v3 ids', async () => {
    const { writeFile } = await import('node:fs/promises')
    await writeFile(lockPath, JSON.stringify({
      version: 2,
      generatedAt: '2025-03-07T12:00:00Z',
      entries: {
        'common::nav.home': {
          sourceHash: 'a1b2c3d4',
          translatedAt: '2025-03-07T12:00:00Z',
          targets: { de: 'f1a2b3c4' },
        },
      },
    }), 'utf-8')

    const manager = new LockManager(lockPath)
    const lock = await manager.read()
    await manager.write(lock)

    expect(lock.version).toBe(3)
    expect(lock.entries['common::nav.home::::']).toBeDefined()
    expect(lock.entries['common::nav.home']).toBeUndefined()
    const written = JSON.parse(await readFile(lockPath, 'utf-8')) as TranslationLock
    expect(written.version).toBe(3)
    expect(written.entries['common::nav.home::::']).toBeDefined()
  })
})

describe('LockManager.write', () => {
  it('writes file with correct structure', async () => {
    const manager = new LockManager(lockPath)
    const lock: TranslationLock = {
      version: 3,
      generatedAt: '2025-01-01T00:00:00Z',
      entries: {},
    }

    await manager.write(lock)

    const raw = await readFile(lockPath, 'utf-8')
    const written = JSON.parse(raw) as TranslationLock
    expect(written.version).toBe(3)
    expect(written.generatedAt).not.toBe('2025-01-01T00:00:00Z') // updated on write
    expect(written.entries).toEqual({})
  })

  it('uses atomic write with temp file', async () => {
    const { access } = await import('node:fs/promises')

    const manager = new LockManager(lockPath)
    const lock: TranslationLock = {
      version: 3,
      generatedAt: '2025-01-01T00:00:00Z',
      entries: {},
    }

    await manager.write(lock)

    // After successful write, target file exists and tmp does not
    const targetExists = await access(lockPath).then(() => true, () => false)
    expect(targetExists).toBe(true)

    const tmpExists = await access(`${lockPath}.tmp`).then(() => true, () => false)
    expect(tmpExists).toBe(false)

    // Verify the file was actually written (not empty)
    const content = await readFile(lockPath, 'utf-8')
    const parsed = JSON.parse(content) as TranslationLock
    expect(parsed.version).toBe(3)
  })
})

describe('LockManager.update', () => {
  it('adds a new entry', async () => {
    const { writeFile } = await import('node:fs/promises')
    await writeFile(lockPath, JSON.stringify(lockSample), 'utf-8')

    const manager = new LockManager(lockPath)
    await manager.read()
    await manager.update('common::nav.contact::::', 'abc123', { de: 'Kontakt', fr: 'Contact' })

    const entry = manager.getEntry('common::nav.contact::::')
    expect(entry).toBeDefined()
    expect(entry!.sourceHash).toBe('abc123')
    expect(entry!.targets).toHaveProperty('de')
    expect(entry!.targets).toHaveProperty('fr')
  })

  it('updates an existing entry', async () => {
    const { writeFile } = await import('node:fs/promises')
    await writeFile(lockPath, JSON.stringify(lockSample), 'utf-8')

    const manager = new LockManager(lockPath)
    await manager.read()
    await manager.update('common::nav.home::::', 'newhash', { de: 'Startseite' })

    const entry = manager.getEntry('common::nav.home::::')
    expect(entry).toBeDefined()
    expect(entry!.sourceHash).toBe('newhash')
    expect(entry!.targets).toHaveProperty('de')
    expect(entry!.targets).toHaveProperty('fr') // preserved from before
  })
})

describe('LockManager.getEntry', () => {
  it('returns entry by id', async () => {
    const { writeFile } = await import('node:fs/promises')
    await writeFile(lockPath, JSON.stringify(lockSample), 'utf-8')

    const manager = new LockManager(lockPath)
    await manager.read()
    const entry = manager.getEntry('common::nav.home::::')

    expect(entry).toBeDefined()
    expect(entry!.sourceHash).toBe('a1b2c3d4')
  })

  it('returns undefined for missing key', async () => {
    const { writeFile } = await import('node:fs/promises')
    await writeFile(lockPath, JSON.stringify(lockSample), 'utf-8')

    const manager = new LockManager(lockPath)
    await manager.read()
    const entry = manager.getEntry('common::nonexistent::::')

    expect(entry).toBeUndefined()
  })
})

describe('LockManager.hasChanged', () => {
  it('returns true for different hash', async () => {
    const { writeFile } = await import('node:fs/promises')
    await writeFile(lockPath, JSON.stringify(lockSample), 'utf-8')

    const manager = new LockManager(lockPath)
    await manager.read()

    expect(manager.hasChanged('common::nav.home::::', 'differenthash')).toBe(true)
  })

  it('returns false for same hash', async () => {
    const { writeFile } = await import('node:fs/promises')
    await writeFile(lockPath, JSON.stringify(lockSample), 'utf-8')

    const manager = new LockManager(lockPath)
    await manager.read()

    expect(manager.hasChanged('common::nav.home::::', 'a1b2c3d4')).toBe(false)
  })
})

describe('Lock key format', () => {
  it('uses entry ids', async () => {
    const manager = new LockManager(lockPath)
    await manager.update('my-ns::my.key::::', 'hash123', { en: 'value' })

    const entry = manager.getEntry('my-ns::my.key::::')
    expect(entry).toBeDefined()

    // Verify the raw lock has the composite key format
    const raw = await readFile(lockPath, 'utf-8')
    const lock = JSON.parse(raw) as TranslationLock
    expect(lock.entries['my-ns::my.key::::']).toBeDefined()
  })
})
