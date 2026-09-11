import type { GroupedText } from '../shared/context-grouper.js'

const MAX_TEXTS_PER_BATCH = 50
const MAX_BODY_SIZE_BYTES = 128 * 1024 // 128 KiB

export interface Batch {
  texts: GroupedText[]
  context?: string
}

/**
 * Split texts into batches respecting:
 * - Max `maxTexts` texts per batch (hard-capped at 50 by the DeepL API)
 * - Max 128 KiB estimated body size
 */
export function createBatches(texts: GroupedText[], context?: string, maxTexts = MAX_TEXTS_PER_BATCH): Batch[] {
  if (texts.length === 0) return []

  const perBatch = Math.min(Math.max(1, maxTexts), MAX_TEXTS_PER_BATCH)
  const baseOverhead = 200 + (context ? context.length + 20 : 0)
  const batches: Batch[] = []
  let current: GroupedText[] = []
  let currentSize = baseOverhead

  for (const text of texts) {
    const textSize = text.key.length + text.value.length + 50

    // Single text exceeds limit → send alone
    if (textSize + baseOverhead > MAX_BODY_SIZE_BYTES) {
      if (current.length > 0) {
        batches.push({ texts: current, context })
        current = []
        currentSize = baseOverhead
      }
      batches.push({ texts: [text], context })
      continue
    }

    // Would exceed text count or size limit
    if (current.length >= perBatch || currentSize + textSize > MAX_BODY_SIZE_BYTES) {
      if (current.length > 0) {
        batches.push({ texts: current, context })
      }
      current = [text]
      currentSize = baseOverhead + textSize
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
