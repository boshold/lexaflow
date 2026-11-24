import type { TranslateBatchRequest } from '../../types/adapter.js'
import { countTokens } from './tokens.js'
import { formCategories } from './prompt.js'

export type AiRequestText = TranslateBatchRequest['texts'][number]

export interface AiBatchItem extends Omit<AiRequestText, 'id'> {
  id: string
}

export interface AiBatch {
  items: AiBatchItem[]
  idMap: Map<string, string[]>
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
    text.generated === true,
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

/** Context travels per item, so one request holds several contexts; items of one context stay adjacent */
function byContext<T extends { text: AiRequestText }>(entries: readonly T[]): T[] {
  const groups = new Map<string | undefined, T[]>()
  for (const entry of entries) {
    const group = groups.get(entry.text.context)
    if (group) group.push(entry)
    else groups.set(entry.text.context, [entry])
  }
  return [...groups.values()].flat()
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

  // Plural-shaped items get batches of their own: in a plural-shaped request the model answers every item with forms
  const plural = (entry: { text: AiRequestText }) => formCategories(entry.text) !== undefined
  const ordered = [...byContext(unique.filter(entry => !plural(entry))), ...byContext(unique.filter(plural))]
  const batches: AiBatch[] = []
  let current: Array<{ text: AiRequestText; requestIds: string[] }> = []
  let currentTokens = 0

  const flush = (): void => {
    if (current.length === 0) return
    const items = current.map((entry, index) => itemForBatch(entry.text, String(index + 1)))
    const idMap = new Map(items.map((item, index) => [item.id, current[index]!.requestIds]))
    batches.push({ items, idMap })
    current = []
    currentTokens = 0
  }

  for (const entry of ordered) {
    const shapeChanges = current[0] !== undefined && plural(current[0]) !== plural(entry)
    if (shapeChanges || current.length >= batchSize) flush()
    let itemTokens = await measure(JSON.stringify(itemForBatch(entry.text, String(current.length + 1))))
    if (current.length > 0 && currentTokens + itemTokens > maxTokens) {
      flush()
      itemTokens = await measure(JSON.stringify(itemForBatch(entry.text, '1')))
    }
    current.push(entry)
    currentTokens += itemTokens
  }
  flush()

  return batches
}
