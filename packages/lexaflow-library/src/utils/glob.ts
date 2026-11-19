import { readdirSync } from 'node:fs'
import { resolve, relative, sep } from 'node:path'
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

/**
 * Static base paths of source globs, for watchers without glob support.
 */
export function resolveWatchRoots(patterns: string[], cwd: string): string[] {
  const roots = patterns.map((p) => resolve(cwd, mm.scan(p).base || '.'))
  return [...new Set(roots)]
}

export function isSourceFile(relativePath: string, patterns: string[]): boolean {
  return mm.isMatch(relativePath, patterns)
}

export function isExcludedPath(path: string, cwd: string): boolean {
  return relative(cwd, path).split(sep).some((segment) => EXCLUDED_DIRS.has(segment))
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

/** A `--keys` pattern that matches exactly this key: glob characters escaped */
export function escapeKeyPattern(key: string): string {
  return key.replace(/[\\*?[\]{}(),!+@|^$]/g, '\\$&')
}
