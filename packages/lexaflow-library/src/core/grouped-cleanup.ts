import type { ReviewRunResult, TranslateResult } from '../types/engine.js'
import { RunStoppedError } from './errors.js'
import { drainExecutionCleanup, ExecutionCleanupError, isExecutionStopped, type ExecutionControl } from './execution-control.js'
import { withUsage } from './usage.js'

export interface GroupedCleanupState<T extends TranslateResult | ReviewRunResult> {
  result?: T
  error?: ExecutionCleanupError
}

export async function captureGroupedCleanup<T extends TranslateResult | ReviewRunResult>(control: ExecutionControl, state: GroupedCleanupState<T>): Promise<void> {
  try { await drainExecutionCleanup(control) }
  catch (error) {
    if (!(error instanceof ExecutionCleanupError)) throw error
    state.error ??= error
  }
}

export async function finishGroupedCleanup<T extends TranslateResult | ReviewRunResult>(control: ExecutionControl, state: GroupedCleanupState<T>, priorFailure: { error: unknown } | undefined): Promise<void> {
  await captureGroupedCleanup(control, state)
  if (state.error === undefined) return
  if (priorFailure !== undefined && !(priorFailure.error instanceof ExecutionCleanupError) && !(priorFailure.error instanceof RunStoppedError) && !isExecutionStopped(priorFailure.error)) return
  const result = state.result
  if (result !== undefined && !result.diagnostics?.some(diagnostic => diagnostic.code === 'CLEANUP_TIMEOUT')) {
    result.diagnostics ??= []
    result.diagnostics.push({ code: 'CLEANUP_TIMEOUT', message: state.error.message, severity: 'error' })
  }
  const failure = new ExecutionCleanupError(result)
  throw result?.usage === undefined ? failure : withUsage(failure, result.usage.total)
}
