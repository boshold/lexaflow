import type { TranslateBatchRequest } from '../../types/adapter.js'
import { groupByContext } from '../shared/context-grouper.js'
import { countTokens } from './tokens.js'

export type AiRequestText = TranslateBatchRequest['texts'][number]

export interface AiBatchItem extends Omit<AiRequestText, 'id'> {
  id: string
}

export interface AiBatch {
  items: AiBatchItem[]
  idMap: Map<string, string[]>
  context?: string
}

export interface BatchOptions {
  batchSize: number
  maxTokens: number
  countTokens?: (value: string) => number | Promise<number>
  /** Extra part of the dedupe key; texts with the same content but a different group key are sent separately */
  groupKey?: (text: AiRequestText) => string
}

function dedupeKey(text: AiRequestText): string {
  return JSON.stringify([
    text.value,
    text.context,
    text.example,
    text.note,
    text.maxLength,
    text.pluralForm,
    text.contextVariant,
    text.pipePluralForms,
    text.pipePluralCategories,
    text.countMessage,
    text.pluralProfile,
    text.pluralFormIndex,
    text.countVariables,
  ])
}

function itemForBatch(text: AiRequestText, id: string): AiBatchItem {
  return {
    id,
    key: text.key,
    value: text.value,
    ...(text.context !== undefined && { context: text.context }),
    ...(text.example !== undefined && { example: text.example }),
    ...(text.note !== undefined && { note: text.note }),
    ...(text.maxLength !== undefined && { maxLength: text.maxLength }),
    ...(text.pluralForm !== undefined && { pluralForm: text.pluralForm }),
    ...(text.contextVariant !== undefined && { contextVariant: text.contextVariant }),
    ...(text.generated !== undefined && { generated: text.generated }),
    ...(text.pipePluralForms !== undefined && { pipePluralForms: text.pipePluralForms }),
    ...(text.pipePluralCategories !== undefined && { pipePluralCategories: text.pipePluralCategories }),
    ...(text.countMessage === true && { countMessage: true }),
    ...(text.pluralProfile === undefined ? {} : { pluralProfile: text.pluralProfile }),
    ...(text.pluralFormIndex === undefined ? {} : { pluralFormIndex: text.pluralFormIndex }),
    ...(text.countVariables === undefined ? {} : { countVariables: text.countVariables }),
  }
}

export async function buildBatches(texts: AiRequestText[], options: BatchOptions): Promise<AiBatch[]> {
  if (texts.length === 0) return []

  const batchSize = Math.max(1, Math.floor(options.batchSize))
  const maxTokens = Math.max(1, Math.floor(options.maxTokens))
  const measure = options.countTokens ?? countTokens
  const unique: Array<{ text: AiRequestText; requestIds: string[] }> = []
  const byContent = new Map<string, { text: AiRequestText; requestIds: string[] }>()
  for (const text of texts) {
    const key = options.groupKey ? JSON.stringify([dedupeKey(text), options.groupKey(text)]) : dedupeKey(text)
    const existing = byContent.get(key)
    if (existing) {
      existing.requestIds.push(text.id)
    } else {
      const entry = { text, requestIds: [text.id] }
      byContent.set(key, entry)
      unique.push(entry)
    }
  }

  const byId = new Map(unique.map(entry => [entry.text.id, entry]))
  const groups = groupByContext(unique.map(entry => entry.text))
  const batches: AiBatch[] = []

  for (const group of groups) {
    const groupEntries = group.texts.flatMap(groupedText => {
      const entry = byId.get(groupedText.id)
      return entry ? [entry] : []
    })

    let current: Array<{ text: AiRequestText; requestIds: string[] }> = []
    const contextTokens = await measure(JSON.stringify({ context: group.context ?? null }))
    let currentTokens = contextTokens

    const flush = (): void => {
      if (current.length === 0) return
      const items = current.map((entry, index) => itemForBatch(entry.text, String(index + 1)))
      const idMap = new Map(items.map((item, index) => [item.id, current[index]!.requestIds]))
      batches.push({ items, idMap, ...(group.context !== undefined && { context: group.context }) })
      current = []
      currentTokens = contextTokens
    }

    for (const entry of groupEntries) {
      const shortId = String(current.length + 1)
      const itemTokens = await measure(JSON.stringify(itemForBatch(entry.text, shortId)))
      if (current.length > 0 && (current.length >= batchSize || currentTokens + itemTokens > maxTokens)) {
        flush()
      }
      current.push(entry)
      currentTokens += await measure(JSON.stringify(itemForBatch(entry.text, String(current.length))))
    }
    flush()
  }

  return batches
}
