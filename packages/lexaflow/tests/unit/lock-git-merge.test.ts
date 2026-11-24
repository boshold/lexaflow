import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseLock, serializeLock } from '@bosdev/lexaflow-library'
import type { TranslationLock } from '@bosdev/lexaflow-library'
import { setupLockMergeDriver } from '../../src/cli/lock-merge-driver.js'

const LOCK = 'lexaflow.lock.json'
const BIN = resolve(import.meta.dirname, '../../dist/bin/lexaflow.js')
const repos: string[] = []

afterEach(() => {
  for (const repo of repos.splice(0)) rmSync(repo, { recursive: true, force: true })
})

function lockWith(keys: string[], edits: Record<string, string> = {}, revision = 0): TranslationLock {
  return { version: 8, revision, groups: Object.fromEntries(keys.map(key => [JSON.stringify(['app', [key]]), { targets: { de: {
    valueHash: (edits[key] === 'ours' ? 'b' : edits[key] === 'theirs' ? 'c' : edits[key] === 'same' ? 'd' : 'a').repeat(64), inputHash: 'c'.repeat(64), origin: 'machine',
  } } }])) }
}

function git(repo: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8', stdio: 'pipe' })
}

/** Commits `base`, then `ours` and `theirs` on two branches, and merges theirs into ours. */
function merge(base: TranslationLock | undefined, ours: TranslationLock, theirs: TranslationLock, driver = true): { clean: boolean; lock: () => TranslationLock; raw: () => string } {
  // Inside the test tree, not the system temp dir
  const repo = mkdtempSync(join(import.meta.dirname, '.git-merge-'))
  repos.push(repo)
  git(repo, 'init', '-q', '-b', 'main')
  if (driver) setupLockMergeDriver(repo, LOCK, `"${process.execPath}" "${BIN}"`)
  const write = (lock: TranslationLock) => writeFileSync(join(repo, LOCK), serializeLock(lock))
  if (base) write(base)
  else writeFileSync(join(repo, 'README.md'), 'test\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-q', '-m', 'base')
  git(repo, 'checkout', '-q', '-b', 'theirs')
  write(theirs)
  git(repo, 'add', '.')
  git(repo, 'commit', '-q', '-m', 'theirs')
  git(repo, 'checkout', '-q', 'main')
  write(ours)
  git(repo, 'add', '.')
  git(repo, 'commit', '-q', '-m', 'ours')
  let clean = true
  try {
    git(repo, 'merge', '-q', '--no-edit', 'theirs')
  }
  catch {
    clean = false
  }
  const raw = () => readFileSync(join(repo, LOCK), 'utf8')
  return { clean, raw, lock: () => parseLock(raw(), LOCK) }
}

const base = Array.from({ length: 10 }, (_, index) => `key${10 + index}`)

describe('lock merge driver in git', () => {
  it('merges hand-written stale input baselines per locale', () => {
    const entry = (de: string, en: string): TranslationLock => ({ version: 8, revision: 0, groups: {
      '["app",["save"]]': { targets: {
        de: { valueHash: de.repeat(64), inputHash: 'a'.repeat(64), origin: 'machine' },
        en: { valueHash: en.repeat(64), inputHash: 'b'.repeat(64), origin: 'machine' },
      } },
    } })
    const result = merge(entry('a', 'b'), entry('c', 'b'), entry('a', 'd'))
    expect(result.clean).toBe(true)
    expect(result.lock()).toEqual({ ...entry('c', 'd'), revision: 1 })
  })

  it('is registered in .gitattributes and the local git config', () => {
    const repo = mkdtempSync(join(import.meta.dirname, '.git-merge-'))
    repos.push(repo)
    git(repo, 'init', '-q')
    expect(setupLockMergeDriver(repo, `i18n/${LOCK}`, 'pnpm exec lexaflow')).toEqual({ pattern: `i18n/${LOCK}`, attributesAdded: true })
    expect(setupLockMergeDriver(repo, `i18n/${LOCK}`, 'pnpm exec lexaflow')).toEqual({ pattern: `i18n/${LOCK}`, attributesAdded: false })
    expect(readFileSync(join(repo, '.gitattributes'), 'utf8')).toBe(`i18n/${LOCK} merge=lexaflow\n`)
    expect(git(repo, 'config', 'merge.lexaflow.driver').trim()).toBe('pnpm exec lexaflow lock merge-driver %O %A %B')
  })

  it('registers a custom lock path literally in Git', () => {
    const repo = mkdtempSync(join(import.meta.dirname, '.git-merge-'))
    repos.push(repo)
    git(repo, 'init', '-q')
    const file = 'my locales/[de]/lock file.json'
    expect(setupLockMergeDriver(repo, file)?.attributesAdded).toBe(true)
    expect(setupLockMergeDriver(repo, file)?.attributesAdded).toBe(false)
    expect(git(repo, 'check-attr', '-z', 'merge', '--', file, 'my locales/d/lock file.json').split('\0'))
      .toEqual([file, 'merge', 'lexaflow', 'my locales/d/lock file.json', 'merge', 'unspecified', ''])
  })

  it('leaves attributes untouched when Git cannot register the driver', () => {
    const repo = mkdtempSync(join(import.meta.dirname, '.git-merge-'))
    repos.push(repo)
    git(repo, 'init', '-q')
    const attributes = join(repo, '.gitattributes')
    writeFileSync(attributes, '*.txt text\n')
    expect(() => setupLockMergeDriver(repo, '../external.json')).toThrow('inside the Git repository')
    writeFileSync(join(repo, '.git/config.lock'), '')
    expect(() => setupLockMergeDriver(repo, LOCK)).toThrow('local Git configuration')
    expect(readFileSync(attributes, 'utf8')).toBe('*.txt text\n')
  })

  it.each([
    ['at the end', 'key20', 'key21'],
    ['at the start', 'key00', 'key01'],
    ['in the middle', 'key14a', 'key14b'],
  ])('merges keys added at the same place (%s)', (_place, ourKey, theirKey) => {
    const result = merge(lockWith(base), lockWith([...base, ourKey]), lockWith([...base, theirKey]))
    expect(result.clean).toBe(true)
    expect(result.raw()).toBe(serializeLock(lockWith([...base, ourKey, theirKey], {}, 1)))
  })

  it('merges edits of adjacent entries without reverting either', () => {
    const result = merge(lockWith(base), lockWith(base, { key14: 'ours' }), lockWith(base, { key15: 'theirs' }))
    expect(result.clean).toBe(true)
    expect(result.lock()).toEqual(lockWith(base, { key14: 'ours', key15: 'theirs' }, 1))
  })

  it('accepts the same edit of one entry on both sides', () => {
    const edited = lockWith(base, { key12: 'same' })
    const result = merge(lockWith(base), edited, edited)
    expect(result.clean).toBe(true)
    expect(result.lock()).toEqual(edited)
  })

  it('marks different edits of one entry as a conflict and keeps ours, as valid JSON', () => {
    const result = merge(lockWith(base), lockWith(base, { key12: 'ours' }), lockWith(base, { key12: 'theirs', key18: 'theirs' }))
    expect(result.clean).toBe(false)
    expect(result.raw()).not.toMatch(/^<{7}/m)
    expect(result.lock()).toEqual(lockWith(base, { key12: 'ours', key18: 'theirs' }, 1))
  })

  it('merges deletions on both sides with an addition', () => {
    const result = merge(
      lockWith(base),
      lockWith(base.filter(key => key !== 'key12')),
      lockWith([...base.filter(key => key !== 'key17'), 'key20']),
    )
    expect(result.clean).toBe(true)
    expect(result.lock()).toEqual(lockWith([...base.filter(key => key !== 'key12' && key !== 'key17'), 'key20'], {}, 1))
  })

  it('merges a lock created on both branches (empty base)', () => {
    const result = merge(undefined, lockWith(['key10', 'key11']), lockWith(['key11', 'key12']))
    expect(result.clean).toBe(true)
    expect(result.lock()).toEqual(lockWith(['key10', 'key11', 'key12'], {}, 1))
  })

  it('without the driver, git falls back to a text conflict instead of a silent revert', () => {
    const result = merge(lockWith(base), lockWith(base, { key14: 'ours' }), lockWith(base, { key15: 'theirs' }), false)
    expect(result.clean).toBe(false)
    expect(result.raw()).toMatch(/^<{7}/m)
  })
})
