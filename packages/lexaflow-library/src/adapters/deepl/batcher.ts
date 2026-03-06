import type { GroupedText } from './context-grouper.js'

const MAX_TEXTS_PER_BATCH = 50
const MAX_BODY_SIZE_BYTES = 128 * 1024 // 128 KiB

export interface Batch {
  texts: GroupedText[]
  context?: string
}

function estimateSize(texts: GroupedText[], context?: string): number {
  let size = 0
  for (const t of texts) {
    // Estimate: key + value + XML overhead + JSON overhead
    size += t.key.length + t.value.length + 50
  }
  if (context) size += context.length + 20
  // Base request overhead (parameters, headers estimate)
  size += 200
  return size
}

/**
 * Split texts into batches respecting:
 * - Max 50 texts per batch
 * - Max 128 KiB estimated body size
 */
export function createBatches(texts: GroupedText[], context?: string): Batch[] {
  if (texts.length === 0) return []

  const batches: Batch[] = []
  let current: GroupedText[] = []
  let currentSize = 200 + (context ? context.length + 20 : 0)

  for (const text of texts) {
    const textSize = text.key.length + text.value.length + 50

    // Single text exceeds limit → send alone
    if (textSize + 200 + (context ? context.length + 20 : 0) > MAX_BODY_SIZE_BYTES) {
      if (current.length > 0) {
        batches.push({ texts: current, context })
        current = []
        currentSize = 200 + (context ? context.length + 20 : 0)
      }
      batches.push({ texts: [text], context })
      continue
    }

    // Would exceed text count or size limit
    if (current.length >= MAX_TEXTS_PER_BATCH || currentSize + textSize > MAX_BODY_SIZE_BYTES) {
      if (current.length > 0) {
        batches.push({ texts: current, context })
      }
      current = [text]
      currentSize = 200 + (context ? context.length + 20 : 0) + textSize
    } else {
      current.push(text)
      currentSize += textSize
    }
  }

  if (current.length > 0) {
    batches.push({ texts: current, context })
  }

  return batches
}
