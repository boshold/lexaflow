import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseLock, serializeLock } from '@bosdev/lexaflow-library'
import type { TranslationLock } from '@bosdev/lexaflow-library'
import { lockMergeDriverHandler } from '../../src/cli/commands/lock.js'

const dirs: string[] = []
afterEach(async () => { vi.restoreAllMocks(); for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }) })

function lock(targets: Record<string, string>, revision = 0): TranslationLock {
  return { version: 8, revision, groups: Object.fromEntries(Object.entries(targets).map(([key, hash]) => [JSON.stringify(['app', [key]]), {
    targets: { de: { valueHash: hash.repeat(64), inputHash: 'c'.repeat(64), origin: 'machine' } },
  }])) }
}

async function driver(base: TranslationLock, ours: TranslationLock, theirs: TranslationLock, warn = vi.fn()) {
  const cwd = await mkdtemp(join(tmpdir(), 'lexaflow-merge-driver-')); dirs.push(cwd)
  const files = { base: join(cwd, 'base'), ours: join(cwd, 'ours'), theirs: join(cwd, 'theirs') }
  await writeFile(files.base, serializeLock(base))
  await writeFile(files.ours, serializeLock(ours))
  await writeFile(files.theirs, serializeLock(theirs))
  const code = await lockMergeDriverHandler(files.base, files.ours, files.theirs, cwd, warn)
  return { code, merged: async () => parseLock(await readFile(files.ours, 'utf8'), files.ours) }
}

describe('lock merge driver handler', () => {
  it('merges entries added on both sides into ours and exits 0', async () => {
    const warn = vi.fn()
    const result = await driver(lock({ a: 'a' }), lock({ a: 'a', b: 'b' }), lock({ a: 'a', c: 'd' }), warn)
    expect(result.code).toBe(0)
    expect(warn).not.toHaveBeenCalled()
    expect(Object.keys((await result.merged()).groups).sort()).toEqual([JSON.stringify(['app', ['a']]), JSON.stringify(['app', ['b']]), JSON.stringify(['app', ['c']])])
  })

  it('names each conflicting entry on stderr and exits 1', async () => {
    const warn = vi.fn()
    const result = await driver(lock({ a: 'a' }), lock({ a: 'b' }), lock({ a: 'd' }), warn)
    expect(result.code).toBe(1)
    expect(warn).toHaveBeenCalledExactlyOnceWith(`LOCK_MERGE_CONFLICT: [de] ${JSON.stringify(['app', ['a']])}`)
  })
})
