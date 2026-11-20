import { z } from 'zod'
import { createLogger, mergeGroupedGitArtifacts } from '@bosdev/lexaflow-library'

const logger = createLogger('cli')
const ConflictSchema = z.tuple([z.string(), z.string()])

function describeConflict(id: string): string {
  try {
    const parsed = ConflictSchema.safeParse(JSON.parse(id))
    return parsed.success ? `[${parsed.data[1]}] ${parsed.data[0]}` : id
  } catch { return id }
}

/** git merge driver: merges the lock entries of %O %A %B into %A; logs diagnostics and conflicting entries to stderr. */
export async function lockMergeDriverHandler(base: string, ours: string, theirs: string, cwd = process.cwd(), warn: (line: string) => void = line => logger.warn(line)): Promise<number> {
  const result = await mergeGroupedGitArtifacts({ base, ours, theirs, cwd })
  for (const diagnostic of result.diagnostics) warn(`${diagnostic.code}: ${diagnostic.message}`)
  for (const id of result.conflicts) warn(`LOCK_MERGE_CONFLICT: ${describeConflict(id)}`)
  return result.exitCode
}
