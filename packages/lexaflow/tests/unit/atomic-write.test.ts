import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeFileAtomic } from '../../src/cli/atomic-write.js'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

describe('writeFileAtomic', () => {
  it('replaces the file and leaves no temp file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lexaflow-atomic-')); dirs.push(dir)
    writeFileSync(join(dir, 'baseline.txt'), 'old')
    await writeFileAtomic(join(dir, 'baseline.txt'), 'new')
    expect(readFileSync(join(dir, 'baseline.txt'), 'utf8')).toBe('new')
    expect(readdirSync(dir)).toEqual(['baseline.txt'])
  })

  it('keeps the old file and removes the temp file when the rename fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lexaflow-atomic-')); dirs.push(dir)
    mkdirSync(join(dir, 'target'))
    writeFileSync(join(dir, 'target', 'keep'), 'x')
    await expect(writeFileAtomic(join(dir, 'target'), 'new')).rejects.toThrow()
    expect(readdirSync(dir)).toEqual(['target'])
  })
})
