import { createExecutionControl, isExecutionStopped, type ExecutionControlOptions } from '../core/execution-control.js'

export async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
  options: ExecutionControlOptions & { stopOnError?: boolean } = {},
): Promise<PromiseSettledResult<R>[]> {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError('Concurrency limit must be a positive integer')
  }

  const results = new Array<PromiseSettledResult<R>>(items.length)
  const control = createExecutionControl(options)
  let nextIndex = 0
  let stopped = false
  let stopReason: unknown

  async function worker(): Promise<void> {
    while (!stopped && nextIndex < items.length) {
      const index = nextIndex++
      try {
        control.throwIfStopped()
        results[index] = { status: 'fulfilled', value: await control.wait(fn(items[index]!, index)) }
      } catch (reason) {
        results[index] = { status: 'rejected', reason }
        if (options.stopOnError || isExecutionStopped(reason)) {
          stopped = true
          stopReason = reason
        }
      }
    }
  }

  try {
    const workerCount = Math.min(limit, items.length)
    await Promise.all(Array.from({ length: workerCount }, () => worker()))
    for (let index = nextIndex; index < items.length; index++) {
      results[index] = { status: 'rejected', reason: stopReason }
    }
    control.throwIfStopped()
    return results
  } finally { control.dispose() }
}

export interface Semaphore {
  run<T>(task: () => Promise<T>, control?: ExecutionControlOptions): Promise<T>
}

export function createSemaphore(limit: number): Semaphore {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError('Concurrency limit must be a positive integer')
  }
  let active = 0
  const waiting: Array<() => void> = []
  return {
    async run(task, options = {}) {
      const control = createExecutionControl(options)
      let acquired = false
      let wake: (() => void) | undefined
      try {
        control.throwIfStopped()
        if (active >= limit) await control.wait(new Promise<void>(resolve => {
          wake = () => { active++; acquired = true; resolve() }
          waiting.push(wake)
        }))
        else { active++; acquired = true }
        control.throwIfStopped()
        return await control.wait(task())
      } finally {
        if (wake !== undefined) {
          const index = waiting.indexOf(wake)
          if (index >= 0) waiting.splice(index, 1)
        }
        if (acquired) { active--; waiting.shift()?.() }
        control.dispose()
      }
    },
  }
}
