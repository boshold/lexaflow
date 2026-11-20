import { GroupedOutputError, type RuntimeValue } from '../emitters/grouped.js'
import { renderRuntimeOutput, TransactionError, type RuntimeTransactionOutput } from '../lock/transaction.js'
import { isPathPrefix } from '../utils/source-path.js'

export interface WriteFailure {
  id: string
  code: string
  message: string
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Values that cannot be merged into `original`, isolated one error at a time: the groups at the error path, else
 * the values that fail on their own, else (an error no single value causes) every remaining value.
 */
export function isolateWriteFailures(original: RuntimeValue | undefined, output: RuntimeTransactionOutput): WriteFailure[] {
  const remaining = new Map(output.values)
  const byId = new Map(output.groups.map(group => [group.id, group]))
  const failures: WriteFailure[] = []
  for (;;) {
    const failed = renderError(original, output, remaining)
    if (failed === undefined) return failures
    const { error } = failed
    const path = error instanceof GroupedOutputError ? error.path : []
    const code = error instanceof GroupedOutputError || error instanceof TransactionError ? error.code : 'WRITE_FAILED'
    const overlapping = [...remaining.keys()].filter((id) => {
      const key = byId.get(id)?.runtimeKey
      return path.length > 0 && key !== undefined && (isPathPrefix(path, key) || isPathPrefix(key, path))
    })
    const named = overlapping.length > 0 ? overlapping : failingAlone(original, output, remaining)
    const victims = named.length > 0 ? named : [...remaining.keys()]
    if (victims.length === 0) return failures
    const message = named.length > 0 ? errorMessage(error) : `${errorMessage(error)} (the error names no message; every value of this file was withheld)`
    for (const id of victims) {
      remaining.delete(id)
      failures.push({ id, code, message })
    }
  }
}

/** Values that fail on their own; none when the output fails without any value */
function failingAlone(original: RuntimeValue | undefined, output: RuntimeTransactionOutput, values: ReadonlyMap<string, string>): string[] {
  if (renderError(original, output, new Map()) !== undefined) return []
  return [...values].filter(([id, value]) => renderError(original, output, new Map([[id, value]])) !== undefined).map(([id]) => id)
}

function renderError(original: RuntimeValue | undefined, output: RuntimeTransactionOutput, values: ReadonlyMap<string, string>): { error: unknown } | undefined {
  try { renderRuntimeOutput(original, { ...output, values }) }
  catch (error) { return { error } }
  return undefined
}
