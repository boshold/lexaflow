import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

export const DEFAULT_DRIVER_COMMAND = 'pnpm exec lexaflow'
const DRIVER_NAME = 'lexaflow'

function git(cwd: string, args: string[]): { status: number | undefined; stdout: string } {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  return { status: result.error ? undefined : (result.status ?? undefined), stdout: result.stdout ?? '' }
}

export interface MergeDriverSetup {
  /** Path written to `.gitattributes`, relative to the repository root */
  pattern: string
  attributesAdded: boolean
}

function literalAttributePattern(file: string): string {
  const pattern = file.replace(/^[#!]/, '/$&').replace(/[\\*?[]/g, '\\$&')
  if (/^[\w./-]+$/.test(pattern)) return pattern
  // Git unquotes the attribute field before interpreting its glob.
  const quoted = Array.from(pattern, char => {
    const code = char.charCodeAt(0)
    if (code < 32 || code === 127) return '\\' + code.toString(8).padStart(3, '0')
    return char === '"' || char === '\\' ? '\\' + char : char
  })
  return '"' + quoted.join('') + '"'
}

/**
 * Registers the lock merge driver: `<lock> merge=lexaflow` in the repository's `.gitattributes` and
 * `merge.lexaflow.driver` in the local git config. Returns undefined outside a git repository.
 */
export function setupLockMergeDriver(cwd: string, lockFile: string, command = DEFAULT_DRIVER_COMMAND): MergeDriverSetup | undefined {
  const top = git(cwd, ['rev-parse', '--show-toplevel'])
  if (top.status !== 0) return undefined
  const root = top.stdout.replace(/\r?\n$/, '')
  // git prints the real path; resolve symlinks in cwd too (macOS /var -> /private/var)
  const pattern = relative(root, resolve(realpathSync(cwd), lockFile)).split(sep).join('/')
  if (!pattern || pattern === '..' || pattern.startsWith('../') || isAbsolute(pattern)) {
    throw new Error('The lock file must be inside the Git repository to register its merge driver')
  }
  const line = `${literalAttributePattern(pattern)} merge=${DRIVER_NAME}`
  const attributes = join(root, '.gitattributes')
  const existing = existsSync(attributes) ? readFileSync(attributes, 'utf8') : ''
  const attributesAdded = !existing.split(/\r?\n/).some(entry => entry.trim() === line)
  for (const [setting, value] of [['name', 'lexaflow lock file'], ['driver', `${command} lock merge-driver %O %A %B`]] as const) {
    if (git(root, ['config', `merge.${DRIVER_NAME}.${setting}`, value]).status !== 0) throw new Error('Could not register the lexaflow merge driver in the local Git configuration')
  }
  if (attributesAdded) {
    const separator = existing === '' || existing.endsWith('\n') ? '' : '\n'
    appendFileSync(attributes, `${separator}${line}\n`)
  }
  return { pattern, attributesAdded }
}
