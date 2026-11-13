import { execFileSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { UsageError } from './errors.js'

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 })
}

/** Reads files as they were at a git ref; throws `UsageError` outside a repository or for an unknown ref. */
export class GitRefReader {
  private readonly cache = new Map<string, string | undefined>()

  private constructor(private readonly root: string, private readonly commit: string, private readonly cwd: string, private readonly command: string) {}

  static open(cwd: string, ref: string, command: string): GitRefReader {
    if (ref.startsWith('-')) throw new UsageError(`${command} --since: invalid git ref "${ref}"`)
    let root: string
    try {
      root = git(cwd, ['rev-parse', '--show-toplevel']).trim()
    }
    catch {
      throw new UsageError(`${command} --since: ${cwd} is not in a git repository`)
    }
    let commit: string
    try {
      commit = git(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).trim()
    }
    catch {
      throw new UsageError(`${command} --since: unknown git ref "${ref}"; in a shallow clone, fetch it first (git fetch origin ${ref.replace(/^origin\//, '')})`)
    }
    return new GitRefReader(root, commit, realpathSync(cwd), command)
  }

  /** Content of a file (relative to the working directory) at the ref; undefined when it did not exist there. */
  read(path: string): string | undefined {
    const repoPath = relative(this.root, resolve(this.cwd, path)).split(sep).join('/')
    if (repoPath === '..' || repoPath.startsWith('../') || isAbsolute(repoPath)) {
      throw new UsageError(`${this.command} --since: ${path} is outside the git repository ${this.root}`)
    }
    if (this.cache.has(repoPath)) return this.cache.get(repoPath)
    let content: string | undefined
    try {
      content = git(this.root, ['show', `${this.commit}:${repoPath}`])
    }
    catch {
      content = undefined
    }
    this.cache.set(repoPath, content)
    return content
  }
}
