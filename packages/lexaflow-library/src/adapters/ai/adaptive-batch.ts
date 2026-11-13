import type { BatchSizeChange } from '../../types/adapter.js'
import type { AiBatch } from './batcher.js'

/** A batch counts as failing above this share of items that needed a retry, a split or failed */
export const ADAPTIVE_FAILURE_SHARE = 0.2
export const ADAPTIVE_BATCHES_IN_ROW = 2
export const MIN_ADAPTIVE_BATCH_SIZE = 5

/** Halves the batch size after failing batches in a row; never raises it. */
export class AdaptiveBatchSize {
  readonly changes: BatchSizeChange[] = []
  private failingInRow = 0
  private completed = 0

  constructor(public size: number) {}

  /** Records a finished batch built at `builtWith`; returns the new size when it was lowered. */
  record(items: number, troubled: number, builtWith: number): number | undefined {
    this.completed++
    // Batches built before the last change say nothing about the current size
    if (builtWith > this.size) return undefined
    if (items === 0 || troubled / items <= ADAPTIVE_FAILURE_SHARE) {
      this.failingInRow = 0
      return undefined
    }
    this.failingInRow++
    if (this.failingInRow < ADAPTIVE_BATCHES_IN_ROW || this.size <= MIN_ADAPTIVE_BATCH_SIZE) return undefined
    const to = Math.max(MIN_ADAPTIVE_BATCH_SIZE, Math.floor(this.size / 2))
    this.changes.push({ afterBatch: this.completed, from: this.size, to })
    this.size = to
    this.failingInRow = 0
    return to
  }
}

/** Splits batches larger than `size` into chunks of at most `size` items. */
export function rechunk(batches: readonly AiBatch[], size: number): AiBatch[] {
  return batches.flatMap((batch) => {
    if (batch.items.length <= size) return [batch]
    const chunks: AiBatch[] = []
    for (let start = 0; start < batch.items.length; start += size) {
      const items = batch.items.slice(start, start + size)
      chunks.push({
        items,
        idMap: new Map(items.map(item => [item.id, batch.idMap.get(item.id) ?? []])),
        ...(batch.context !== undefined && { context: batch.context }),
      })
    }
    return chunks
  })
}
