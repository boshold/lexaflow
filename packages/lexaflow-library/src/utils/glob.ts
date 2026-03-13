import { readdirSync } from 'node:fs'
import { resolve, relative } from 'node:path'
import mm from 'micromatch'

/**
 * Resolve source file globs to absolute paths, sorted alphabetically.
 */
export function resolveSourceFiles(patterns: string[], cwd: string): string[] {
  const allFiles = walkDir(cwd)
  const relativePaths = allFiles.map((f) => relative(cwd, f))
  const matched = mm(relativePaths, patterns)
  return matched.sort().map((f) => resolve(cwd, f))
}

const EXCLUDED_DIRS = new Set(['node_modules', '.git', 'dist', '.output', '.nuxt', '.next'])

function walkDir(dir: string): string[] {
  const files: string[] = []
  const entries = readdirSync(dir, { withFileTypes: true })
  for (const entry of entries) {
    const full = resolve(dir, entry.name)
    if (entry.isDirectory()) {
      if (!EXCLUDED_DIRS.has(entry.name)) files.push(...walkDir(full))
    } else {
      files.push(full)
    }
  }
  return files
}

/**
 * Filter keys by glob pattern using micromatch.
 */
export function matchKeys(keys: string[], pattern: string): string[] {
  return mm(keys, pattern)
}
