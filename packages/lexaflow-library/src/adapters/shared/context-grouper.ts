export interface GroupedText {
  /** unique entry id, used to join results back */
  id: string
  /** full key path, kept for `includeKeyContext` */
  key: string
  value: string
  context?: string
}

export interface ContextGroup {
  tier: 1 | 2 | 3
  context?: string
  texts: GroupedText[]
}

/**
 * Groups texts into 3 tiers based on context:
 * - Tier 1: unique context + example → individual requests
 * - Tier 2: shared context (no example) → grouped batch
 * - Tier 3: no context → large batch
 */
export function groupByContext(
  texts: Array<{ id: string; key: string; value: string; context?: string; example?: string }>,
): ContextGroup[] {
  const tier1: ContextGroup[] = []
  const tier2Map = new Map<string, GroupedText[]>()
  const tier3: GroupedText[] = []

  for (const text of texts) {
    if (text.context && text.example) {
      // Tier 1: unique context + example → individual
      tier1.push({
        tier: 1,
        context: `${text.context} Example: ${text.example}`,
        texts: [{ id: text.id, key: text.key, value: text.value, context: text.context }],
      })
    } else if (text.context) {
      // Tier 2: shared context
      if (!tier2Map.has(text.context)) tier2Map.set(text.context, [])
      tier2Map.get(text.context)!.push({ id: text.id, key: text.key, value: text.value, context: text.context })
    } else {
      // Tier 3: no context
      tier3.push({ id: text.id, key: text.key, value: text.value })
    }
  }

  const groups: ContextGroup[] = [...tier1]

  for (const [context, groupTexts] of tier2Map) {
    groups.push({ tier: 2, context, texts: groupTexts })
  }

  if (tier3.length > 0) {
    groups.push({ tier: 3, texts: tier3 })
  }

  return groups
}
