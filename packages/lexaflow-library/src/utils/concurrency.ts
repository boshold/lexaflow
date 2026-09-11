export async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
  options: { stopOnError?: boolean } = {},
): Promise<PromiseSettledResult<R>[]> {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError('Concurrency limit must be a positive integer')
  }

  const results = new Array<PromiseSettledResult<R>>(items.length)
  let nextIndex = 0
  let stopped = false
  let stopReason: unknown

  async function worker(): Promise<void> {
    while (!stopped && nextIndex < items.length) {
      const index = nextIndex++
      try {
        results[index] = { status: 'fulfilled', value: await fn(items[index]!, index) }
      } catch (reason) {
        results[index] = { status: 'rejected', reason }
        if (options.stopOnError) {
          stopped = true
          stopReason = reason
        }
      }
    }
  }

  const workerCount = Math.min(limit, items.length)
  await Promise.all(Array.from({ length: workerCount }, () => worker()))
  for (let index = nextIndex; index < items.length; index++) {
    results[index] = { status: 'rejected', reason: stopReason }
  }
  return results
}
