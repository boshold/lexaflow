import { readdirSync } from 'node:fs'
import { resolve, relative, sep } from 'node:path'
import picomatch from 'picomatch'

/**
 * Resolve source file globs to absolute paths, sorted alphabetically.
 */
export function resolveSourceFiles(patterns: string[], cwd: string): string[] {
  const allFiles = walkDir(cwd)
  const relativePaths = allFiles.map((f) => relative(cwd, f))
  const matched = filterMatches(relativePaths, patterns)
  return matched.sort().map((f) => resolve(cwd, f))
}

/**
 * Static base paths of source globs, for watchers without glob support.
 */
export function resolveWatchRoots(patterns: string[], cwd: string): string[] {
  const roots = patterns.map((p) => resolve(cwd, picomatch.scan(p).base || '.'))
  return [...new Set(roots)]
}

export function isSourceFile(relativePath: string, patterns: string[]): boolean {
  return picomatch(patterns)(relativePath)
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
 * Filter keys by glob pattern.
 */
export function matchKeys(keys: string[], pattern: string): string[] {
  return filterMatches(keys, [pattern])
}

/** Same semantics as `micromatch(list, patterns)`: ordered negation, deduped results */
function filterMatches(list: string[], patterns: string[]): string[] {
  const omit = new Set<string>()
  const keep = new Set<string>()
  const tested = new Set<string>()
  let negatives = 0
  for (const pattern of patterns) {
    const isMatch = picomatch(pattern, { onResult: result => tested.add(result.output) }, true)
    const negated = isMatch.state.negated || isMatch.state.negatedExtglob === true
    if (negated) negatives++
    for (const item of list) {
      const result = isMatch(item, true)
      if (result.isMatch === negated) continue
      if (negated) {
        omit.add(result.output)
      } else {
        omit.delete(result.output)
        keep.add(result.output)
      }
    }
  }
  const result = negatives === patterns.length ? [...tested] : [...keep]
  return result.filter(item => !omit.has(item))
}

/** A `--keys` pattern that matches exactly this key: glob characters escaped */
export function escapeKeyPattern(key: string): string {
  return key.replace(/[\\*?[\]{}(),!+@|^$]/g, '\\$&')
}
