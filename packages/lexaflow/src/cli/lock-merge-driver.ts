import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, realpathSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'

export const DEFAULT_DRIVER_COMMAND = 'npx --no-install lexaflow'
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

/**
 * Registers the lock merge driver: `<lock> merge=lexaflow` in the repository's `.gitattributes` and
 * `merge.lexaflow.driver` in the local git config. Returns undefined outside a git repository.
 */
export function setupLockMergeDriver(cwd: string, lockFile: string, command = DEFAULT_DRIVER_COMMAND): MergeDriverSetup | undefined {
  const top = git(cwd, ['rev-parse', '--show-toplevel'])
  if (top.status !== 0) return undefined
  const root = top.stdout.trim()
  // git prints the real path; resolve symlinks in cwd too (macOS /var -> /private/var)
  const pattern = relative(root, resolve(realpathSync(cwd), lockFile)).split(sep).join('/')
  const line = `${pattern} merge=${DRIVER_NAME}`
  const attributes = join(root, '.gitattributes')
  const existing = existsSync(attributes) ? readFileSync(attributes, 'utf8') : ''
  const attributesAdded = !existing.split(/\r?\n/).some(entry => entry.trim() === line)
  if (attributesAdded) {
    const separator = existing === '' || existing.endsWith('\n') ? '' : '\n'
    appendFileSync(attributes, `${separator}${line}\n`)
  }
  git(root, ['config', `merge.${DRIVER_NAME}.name`, 'lexaflow lock file'])
  git(root, ['config', `merge.${DRIVER_NAME}.driver`, `${command} lock merge-driver %O %A %B`])
  return { pattern, attributesAdded }
}
