import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { access, readFile, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { LockManager, serializeLock, withReviewed, withTranslations } from '../../../src/lock/manager.js'
import type { TranslationLock } from '../../../src/lock/manager.js'
import { TranslationLockSchema } from '../../../src/lock/schema.js'
import { hash } from '../../../src/lock/hasher.js'
import { LockFileError } from '../../../src/core/errors.js'
import lockSample from '../../fixtures/log-sample.json'
import lockV3Sample from '../../fixtures/lock-v3-sample.json'

let tempDir: string
let lockPath: string

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'lexaflow-log-test-'))
  lockPath = join(tempDir, 'test-lock.json')
})

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true })
})

function parseWritten(raw: string): TranslationLock {
  return TranslationLockSchema.parse(JSON.parse(raw))
}

describe('LockManager.read', () => {
  it('parses a valid lock file', async () => {
    await writeFile(lockPath, JSON.stringify(lockSample), 'utf-8')

    const manager = new LockManager(lockPath)
    const lock = await manager.read()

    expect(lock.version).toBe(7)
    expect(lock.entries['common::nav.home::::']).toBeDefined()
    expect(lock.entries['common::nav.home::::']!.targets).toHaveProperty('de')
    expect(lock.entries['common::nav.home::::']!.adopted).toEqual(['fr'])
    expect(manager.hasPendingMigration()).toBe(false)
  })

  it('returns empty lock for missing file', async () => {
    const manager = new LockManager(join(tempDir, 'nonexistent.json'))
    const lock = await manager.read()

    expect(lock.version).toBe(7)
    expect(Object.keys(lock.entries)).toHaveLength(0)
  })

  it('throws a LockFileError naming the file for invalid JSON', async () => {
    await writeFile(lockPath, '{ broken json!!!', 'utf-8')

    const manager = new LockManager(lockPath)
    const error = await manager.read().catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(LockFileError)
    expect(String(error)).toContain(lockPath)
    expect(String(error)).toContain('--reset-lock')
  })

  it('throws a LockFileError for a lock that fails schema validation', async () => {
    await writeFile(lockPath, JSON.stringify({ version: 7, entries: { 'a::b::::': { targets: {} } } }), 'utf-8')

    await expect(new LockManager(lockPath).read()).rejects.toThrow(LockFileError)
  })

  it('detects merge conflict markers explicitly', async () => {
    const content = [
      '{',
      '  "version": 7,',
      '  "entries": {',
      '<<<<<<< HEAD',
      '    "a::x::::": {"sourceHash":"1","targets":{"en":"2"}}',
      '=======',
      '    "a::x::::": {"sourceHash":"3","targets":{"en":"4"}}',
      '>>>>>>> feature',
      '  }',
      '}',
      '',
    ].join('\n')
    await writeFile(lockPath, content, 'utf-8')

    const error = await new LockManager(lockPath).read().catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(LockFileError)
    expect(String(error)).toContain('merge conflict markers (line 4)')
    expect(String(error)).toContain(lockPath)
  })

  it('starts from an empty lock on purpose with reset', async () => {
    await writeFile(lockPath, '<<<<<<< HEAD\n', 'utf-8')

    const manager = new LockManager(lockPath, { reset: true })
    const lock = await manager.read()

    expect(lock).toEqual({ version: 7, entries: {} })
    expect(manager.hasPendingMigration()).toBe(true)
  })

  it('migrates a v3 lock (0.2.0 format) to v7 and rewrites it on the next write', async () => {
    await writeFile(lockPath, JSON.stringify(lockV3Sample, null, 2), 'utf-8')

    const manager = new LockManager(lockPath)
    const lock = await manager.read()

    expect(manager.hasPendingMigration()).toBe(true)
    expect(lock).toEqual({
      version: 7,
      entries: {
        'common::nav.home::::': { sourceHash: 'a1b2c3d4', targets: { de: 'f1a2b3c4d5e6', fr: 'a1b2c3d4e5f6' } },
        'common::nav.about::::': { sourceHash: 'b2c3d4e5', targets: { de: 'c1d2e3f4a5b6', fr: 'd1e2f3a4b5c6' } },
      },
    })

    await manager.write(lock)
    const raw = await readFile(lockPath, 'utf-8')
    expect(raw).not.toContain('generatedAt')
    expect(raw).not.toContain('translatedAt')
    expect(parseWritten(raw).version).toBe(7)
    expect(manager.hasPendingMigration()).toBe(false)
  })

  it('reads a v4 lock and rewrites it as v7 with the end line', async () => {
    const v4 = '{\n  "version": 4,\n  "entries": {\n    "app::kran::::": {"sourceHash":"1","targets":{"de":"x"}}\n  }\n}\n'
    await writeFile(lockPath, v4, 'utf-8')
    const manager = new LockManager(lockPath)
    const lock = await manager.read()
    expect(manager.hasPendingMigration()).toBe(true)
    expect(lock).toEqual({ version: 7, entries: { 'app::kran::::': { sourceHash: '1', targets: { de: 'x' } } } })
    await manager.write(lock)
    expect(await readFile(lockPath, 'utf-8')).toBe('{\n  "version": 7,\n  "entries": {\n    "app::kran::::": {"sourceHash":"1","targets":{"de":"x"}},\n    "~": null\n  }\n}\n')
  })

  it('reads a v5 lock and writes it as v7 with byte-identical entries', async () => {
    const entries = '  "entries": {\n    "app::file::::": {"sourceHash":"1","targets":{"de":"x","fr":"y"},"adopted":["fr"]},\n    "~": null\n  }\n}\n'
    await writeFile(lockPath, `{\n  "version": 5,\n${entries}`, 'utf-8')
    const manager = new LockManager(lockPath)
    const lock = await manager.read()
    expect(manager.hasPendingMigration()).toBe(true)
    await manager.write(lock)
    expect(await readFile(lockPath, 'utf-8')).toBe(`{\n  "version": 7,\n${entries}`)
  })

  it('rejects a lock with a newer version and asks for an upgrade', async () => {
    await writeFile(lockPath, '{\n  "version": 8,\n  "entries": {}\n}\n', 'utf-8')
    await expect(new LockManager(lockPath).read()).rejects.toThrow(
      `Lock file ${lockPath} has version 8, but this Lexaflow reads lock versions up to 7. Upgrade Lexaflow to the version that wrote this lock; do not delete or reset it.`,
    )
  })

  it('rejects a count marker in a v5 lock', async () => {
    await writeFile(lockPath, JSON.stringify({ version: 5, entries: { 'a::b::::': { sourceHash: '1', targets: { cs: 'x' }, count: ['cs'] } } }), 'utf-8')
    await expect(new LockManager(lockPath).read()).rejects.toBeInstanceOf(LockFileError)
  })

  it('migrates v1 lock through v2, v3 and v4 to v7', async () => {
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

    expect(lock.version).toBe(7)
    expect(lock.entries['common::nav.home::::']).toEqual({
      sourceHash: 'a1b2c3d4e5f6',
      targets: { de: 'x1y2z3', fr: 'a1b2c3' },
    })
  })

  it('migrates v2 entries to no-form ids', async () => {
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

    expect(lock.version).toBe(7)
    expect(lock.entries['common::nav.home::::']).toBeDefined()
    expect(lock.entries['common::nav.home']).toBeUndefined()
    const written = parseWritten(await readFile(lockPath, 'utf-8'))
    expect(written.entries['common::nav.home::::']).toBeDefined()
  })
})

describe('LockManager.write', () => {
  it('writes the deterministic layout: sorted ids, one line per entry, trailing newline', async () => {
    const manager = new LockManager(lockPath)
    await manager.write({
      version: 7,
      entries: {
        'ns::b::::': { sourceHash: '2', targets: { fr: 'f', de: 'd' }, adopted: ['fr'] },
        'ns::B::::': { sourceHash: '3', targets: { de: 'x' } },
        'ns::a::::': { sourceHash: '1', targets: { de: 'y' }, adopted: [] },
      },
    })

    expect(await readFile(lockPath, 'utf-8')).toBe([
      '{',
      '  "version": 7,',
      '  "entries": {',
      '    "ns::B::::": {"sourceHash":"3","targets":{"de":"x"}},',
      '    "ns::a::::": {"sourceHash":"1","targets":{"de":"y"}},',
      '    "ns::b::::": {"sourceHash":"2","targets":{"de":"d","fr":"f"},"adopted":["fr"]},',
      '    "~": null',
      '  }',
      '}',
      '',
    ].join('\n'))
  })

  it('writes an empty lock', async () => {
    const manager = new LockManager(lockPath)
    await manager.write({ version: 7, entries: {} })

    expect(await readFile(lockPath, 'utf-8')).toBe('{\n  "version": 7,\n  "entries": {}\n}\n')
  })

  it('drops adopted markers of locales without a target', () => {
    const raw = serializeLock({ version: 7, entries: { 'a::b::::': { sourceHash: '1', targets: { de: 'x' }, adopted: ['fr', 'de', 'de'] } } })
    expect(parseWritten(raw).entries['a::b::::']!.adopted).toEqual(['de'])
  })

  it('does not touch the file when the lock is unchanged', async () => {
    await writeFile(lockPath, serializeLock(TranslationLockSchema.parse(lockSample)), 'utf-8')
    const before = await stat(lockPath)
    const original = await readFile(lockPath, 'utf-8')

    const manager = new LockManager(lockPath)
    const lock = await manager.read()
    await manager.write(lock)

    expect(await readFile(lockPath, 'utf-8')).toBe(original)
    expect((await stat(lockPath)).mtimeMs).toBe(before.mtimeMs)
  })

  it('gives byte-identical output for the same lock built in different order', () => {
    const forward = serializeLock({ version: 7, entries: { 'a::1::::': { sourceHash: 'x', targets: { de: '1', en: '2' } }, 'a::2::::': { sourceHash: 'y', targets: {} } } })
    const backward = serializeLock({ version: 7, entries: { 'a::2::::': { sourceHash: 'y', targets: {} }, 'a::1::::': { sourceHash: 'x', targets: { en: '2', de: '1' } } } })
    expect(forward).toBe(backward)
  })

  it('uses atomic write with temp file', async () => {
    const manager = new LockManager(lockPath)
    await manager.write({ version: 7, entries: {} })

    const targetExists = await access(lockPath).then(() => true, () => false)
    expect(targetExists).toBe(true)
    const tmpExists = await access(`${lockPath}.tmp`).then(() => true, () => false)
    expect(tmpExists).toBe(false)
  })
})

describe('lock merges between branches', () => {
  function lockWithKeys(keys: string[]): TranslationLock {
    return {
      version: 7,
      entries: Object.fromEntries(keys.map(key => [`app::${key}::::`, { sourceHash: hash(key), targets: { en: hash(`${key}-en`) } }])),
    }
  }

  it('merges two branches that each add a different key with git merge-file', async () => {
    const base = Array.from({ length: 20 }, (_, index) => `key${String(index).padStart(2, '0')}`)
    const basePath = join(tempDir, 'base.json')
    const oursPath = join(tempDir, 'ours.json')
    const theirsPath = join(tempDir, 'theirs.json')
    await writeFile(basePath, serializeLock(lockWithKeys(base)), 'utf-8')
    await writeFile(oursPath, serializeLock(lockWithKeys([...base, 'key03a'])), 'utf-8')
    await writeFile(theirsPath, serializeLock(lockWithKeys([...base, 'key15a'])), 'utf-8')

    // Exit code is the number of conflicts
    execFileSync('git', ['merge-file', oursPath, basePath, theirsPath])

    const merged = await readFile(oursPath, 'utf-8')
    expect(merged).toBe(serializeLock(lockWithKeys([...base, 'key03a', 'key15a'])))
  })

  it('merges two branches that change different entries', async () => {
    const keys = ['alpha', 'bravo', 'charlie', 'delta', 'echo']
    const base = lockWithKeys(keys)
    const ours = lockWithKeys(keys)
    ours.entries['app::bravo::::']!.targets.en = 'changed1'
    const theirs = lockWithKeys(keys)
    theirs.entries['app::delta::::']!.targets.fr = 'added'
    const basePath = join(tempDir, 'base.json')
    const oursPath = join(tempDir, 'ours.json')
    const theirsPath = join(tempDir, 'theirs.json')
    await writeFile(basePath, serializeLock(base), 'utf-8')
    await writeFile(oursPath, serializeLock(ours), 'utf-8')
    await writeFile(theirsPath, serializeLock(theirs), 'utf-8')

    execFileSync('git', ['merge-file', oursPath, basePath, theirsPath])

    const merged = parseWritten(await readFile(oursPath, 'utf-8'))
    expect(merged.entries['app::bravo::::']!.targets.en).toBe('changed1')
    expect(merged.entries['app::delta::::']!.targets.fr).toBe('added')
  })
})

describe('LockManager.update', () => {
  it('adds a new entry', async () => {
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
    await writeFile(lockPath, JSON.stringify(lockSample), 'utf-8')

    const manager = new LockManager(lockPath)
    await manager.read()
    await manager.update('common::nav.home::::', 'a1b2c3d4', { de: 'Startseite neu' })

    const entry = manager.getEntry('common::nav.home::::')
    expect(entry).toBeDefined()
    expect(entry!.sourceHash).toBe('a1b2c3d4')
    expect(entry!.targets).toHaveProperty('de')
    expect(entry!.targets).toHaveProperty('fr') // preserved from before
  })

  it('clears other locales and all markers when the source hash changes', async () => {
    await writeFile(lockPath, JSON.stringify(lockSample), 'utf-8')

    const manager = new LockManager(lockPath)
    await manager.read()
    await manager.update('common::nav.home::::', 'newsource', { de: 'Startseite' })

    expect(manager.getEntry('common::nav.home::::')).toEqual({ sourceHash: 'newsource', targets: { de: hash('Startseite') } })
  })

  it('drops the adopted marker of a locale it writes', async () => {
    await writeFile(lockPath, JSON.stringify(lockSample), 'utf-8')

    const manager = new LockManager(lockPath)
    await manager.read()
    await manager.update('common::nav.home::::', 'a1b2c3d4', { fr: 'Accueil' })

    expect(manager.getEntry('common::nav.home::::')!.adopted).toBeUndefined()
  })
})

describe('LockManager.getEntry', () => {
  it('returns entry by id', async () => {
    await writeFile(lockPath, JSON.stringify(lockSample), 'utf-8')

    const manager = new LockManager(lockPath)
    await manager.read()
    const entry = manager.getEntry('common::nav.home::::')

    expect(entry).toBeDefined()
    expect(entry!.sourceHash).toBe('a1b2c3d4')
  })

  it('returns undefined for missing key', async () => {
    await writeFile(lockPath, JSON.stringify(lockSample), 'utf-8')

    const manager = new LockManager(lockPath)
    await manager.read()
    const entry = manager.getEntry('common::nonexistent::::')

    expect(entry).toBeUndefined()
  })
})

describe('LockManager.hasChanged', () => {
  it('returns true for different hash', async () => {
    await writeFile(lockPath, JSON.stringify(lockSample), 'utf-8')

    const manager = new LockManager(lockPath)
    await manager.read()

    expect(manager.hasChanged('common::nav.home::::', 'differenthash')).toBe(true)
  })

  it('returns false for same hash', async () => {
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
    const lock = parseWritten(raw)
    expect(lock.entries['my-ns::my.key::::']).toBeDefined()
  })
})

describe('count markers', () => {
  it('serializes count markers sorted, without duplicates and only for locales with a target', () => {
    const raw = serializeLock({ version: 7, entries: { 'a::b::::': { sourceHash: '1', targets: { cs: 'x', sk: 'y' }, count: ['sk', 'cs', 'cs', 'pl'] } } })
    expect(raw).toContain('{"sourceHash":"1","targets":{"cs":"x","sk":"y"},"count":["cs","sk"]}')
  })

  it('withTranslations keeps count markers for the same source, adds new ones and drops them when the source changes', () => {
    const entry = { sourceHash: '1', targets: { cs: 'x', sk: 'y' }, count: ['cs'] }
    expect(withTranslations(entry, '1', { sk: 'z' }, ['sk'])).toEqual({ sourceHash: '1', targets: { cs: 'x', sk: 'z' }, count: ['cs', 'sk'] })
    expect(withTranslations(entry, '1', { sk: 'z' })).toEqual({ sourceHash: '1', targets: { cs: 'x', sk: 'z' }, count: ['cs'] })
    expect(withTranslations(entry, '2', { sk: 'z' })).toEqual({ sourceHash: '2', targets: { sk: 'z' } })
  })
})

describe('review memory', () => {
  it('serializes review memory sorted and only for locales with a target', () => {
    const raw = serializeLock({ version: 7, entries: { 'a::b::::': { sourceHash: '1', targets: { cs: 'x', sk: 'y' }, reviewed: { sk: 'r2', pl: 'r3', cs: 'r1' } } } })
    expect(raw).toContain('{"sourceHash":"1","targets":{"cs":"x","sk":"y"},"reviewed":{"cs":"r1","sk":"r2"}}')
  })

  it('reads a v6 lock with review memory', async () => {
    await writeFile(lockPath, JSON.stringify({ version: 6, entries: { 'a::b::::': { sourceHash: '1', targets: { cs: 'x' }, reviewed: { cs: 'r1' } } } }), 'utf-8')
    const lock = await new LockManager(lockPath).read()
    expect(lock.entries['a::b::::']?.reviewed).toEqual({ cs: 'r1' })
  })

  it('withTranslations keeps review memory of untouched locales and of a retranslation to the reviewed value', () => {
    const entry = { sourceHash: '1', targets: { cs: hash('x'), sk: hash('y') }, reviewed: { cs: `${hash('x')}:glossary`, sk: `${hash('y')}:unchanged` } }
    expect(withTranslations(entry, '1', { sk: hash('z') })).toEqual({ sourceHash: '1', targets: { cs: hash('x'), sk: hash('z') }, reviewed: { cs: `${hash('x')}:glossary` } })
    expect(withTranslations(entry, '1', { sk: hash('y') })).toEqual(entry)
    expect(withTranslations(entry, '2', { sk: hash('y') })).toEqual({ sourceHash: '2', targets: { sk: hash('y') } })
  })

  it('withReviewed joins the checks of the same value and replaces the memory of another value', () => {
    const entry = { sourceHash: '1', targets: { cs: hash('x') } }
    const first = withReviewed(entry, 'cs', 'x', ['unchanged'])
    expect(first.reviewed).toEqual({ cs: `${hash('x')}:unchanged` })
    expect(withReviewed(first, 'cs', 'x', ['glossary', 'unchanged']).reviewed).toEqual({ cs: `${hash('x')}:glossary,unchanged` })
    expect(withReviewed(first, 'cs', 'y', ['leftover']).reviewed).toEqual({ cs: `${hash('y')}:leftover` })
    expect(withReviewed(entry, 'cs', 'x', [])).toBe(entry)
  })
})

describe('outdated markers (lock v7)', () => {
  it('reads a v6 lock and writes it as v7 with byte-identical entries', async () => {
    const entries = '  "entries": {\n    "app::file::::": {"sourceHash":"1","targets":{"cs":"x","en":"y"},"adopted":["en"],"count":["cs"],"reviewed":{"cs":"r1"}},\n    "~": null\n  }\n}\n'
    await writeFile(lockPath, `{\n  "version": 6,\n${entries}`, 'utf-8')
    const manager = new LockManager(lockPath)
    const lock = await manager.read()
    expect(manager.hasPendingMigration()).toBe(true)
    await manager.write(lock)
    expect(await readFile(lockPath, 'utf-8')).toBe(`{\n  "version": 7,\n${entries}`)
  })

  it('rejects an outdated marker in a v6 lock', async () => {
    await writeFile(lockPath, JSON.stringify({ version: 6, entries: { 'a::b::::': { sourceHash: '1', targets: { en: 'x' }, outdated: ['en'] } } }), 'utf-8')
    await expect(new LockManager(lockPath).read()).rejects.toBeInstanceOf(LockFileError)
  })

  it('serializes outdated markers sorted, without duplicates and only for locales with a target', () => {
    const raw = serializeLock({ version: 7, entries: { 'a::b::::': { sourceHash: '1', targets: { en: 'x', fr: 'y' }, outdated: ['fr', 'en', 'en', 'pl'] } } })
    expect(raw).toContain('{"sourceHash":"1","targets":{"en":"x","fr":"y"},"outdated":["en","fr"]}')
  })

  it('withTranslations keeps the targets of hand-written locales as outdated when the source changes', () => {
    const entry = { sourceHash: '1', targets: { cs: 'x', en: 'y', fr: 'z' }, adopted: ['en'] }
    expect(withTranslations(entry, '2', { cs: 'w' }, [], ['en'])).toEqual({ sourceHash: '2', targets: { cs: 'w', en: 'y' }, outdated: ['en'] })
    expect(withTranslations(entry, '2', { en: 'v' }, [], ['en'])).toEqual({ sourceHash: '2', targets: { en: 'v' } })
    const outdated = { sourceHash: '2', targets: { cs: 'w', en: 'y' }, outdated: ['en'] }
    expect(withTranslations(outdated, '2', { cs: 'u' }, [], ['en'])).toEqual({ sourceHash: '2', targets: { cs: 'u', en: 'y' }, outdated: ['en'] })
    expect(withTranslations(outdated, '2', { en: 'v' }, [], ['en'])).toEqual({ sourceHash: '2', targets: { cs: 'w', en: 'v' } })
    expect(withTranslations(outdated, '3', { cs: 'u' }, [], ['en'])).toEqual({ sourceHash: '3', targets: { cs: 'u', en: 'y' }, outdated: ['en'] })
    expect(withTranslations(outdated, '3', { cs: 'u' })).toEqual({ sourceHash: '3', targets: { cs: 'u' } })
  })
})
