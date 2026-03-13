import type { TranslationEntry } from '../types/entry.js'

interface ContextResolverConfig {
  contextSeparator: string
}

/**
 * Build a map of dotted key paths → resolved context string
 * by walking the parsed source tree.
 */
function buildContextMap(
  parsed: Record<string, unknown>,
  separator: string,
): Map<string, { context?: string; example?: string }> {
  const result = new Map<string, { context?: string; example?: string }>()

  // Handle flat mode: "key.$context" / "key.$example" suffixes
  const flatContexts = new Map<string, string>()
  const flatExamples = new Map<string, string>()

  for (const key of Object.keys(parsed)) {
    if (key.endsWith('.$context') && typeof parsed[key] === 'string') {
      flatContexts.set(key.slice(0, -'.$context'.length), parsed[key] as string)
    }
    if (key.endsWith('.$example') && typeof parsed[key] === 'string') {
      flatExamples.set(key.slice(0, -'.$example'.length), parsed[key] as string)
    }
  }

  // Apply flat contexts/examples
  for (const [prefix, ctx] of flatContexts) {
    // Apply to the exact key and any key that starts with "prefix."
    for (const key of Object.keys(parsed)) {
      if (key === prefix || key.startsWith(`${prefix}.`)) {
        if (key.endsWith('.$context') || key.endsWith('.$example')) continue
        const existing = result.get(key) ?? {}
        existing.context = ctx
        result.set(key, existing)
      }
    }
  }

  for (const [prefix, ex] of flatExamples) {
    // $example only applies to the exact key, not inherited
    const existing = result.get(prefix) ?? {}
    existing.example = ex
    result.set(prefix, existing)
  }

  // Walk nested tree to resolve $context/$contextOverride chains
  function walk(
    obj: Record<string, unknown>,
    pathParts: string[],
    parentContext: string | undefined,
  ): void {
    const nodeContext = resolveNodeContext(obj, parentContext, separator)
    const nodeExample = typeof obj.$example === 'string' ? obj.$example : undefined

    for (const [key, value] of Object.entries(obj)) {
      if (key.startsWith('$')) continue

      const currentPath = [...pathParts, key]
      const dotPath = currentPath.join('.')

      if (isPlainObject(value)) {
        // Check if it's a $value node (leaf with metadata)
        if ('$value' in value) {
          const leafContext = resolveNodeContext(value as Record<string, unknown>, nodeContext, separator)
          const leafExample = typeof (value as Record<string, unknown>).$example === 'string'
            ? (value as Record<string, unknown>).$example as string
            : undefined
          const meta: { context?: string; example?: string } = {}
          if (leafContext !== undefined) meta.context = leafContext
          if (leafExample !== undefined) meta.example = leafExample
          if (meta.context !== undefined || meta.example !== undefined) {
            result.set(dotPath, meta)
          }
        } else if (hasPluralOrGenderKeys(value as Record<string, unknown>)) {
          // Plural/gender object — variants inherit context from parent, example from self or parent
          const innerContext = resolveNodeContext(value as Record<string, unknown>, nodeContext, separator)
          const ownExample = typeof (value as Record<string, unknown>).$example === 'string'
            ? (value as Record<string, unknown>).$example as string
            : undefined
          const effectiveExample = ownExample ?? nodeExample
          const meta: { context?: string; example?: string } = {}
          if (innerContext !== undefined) meta.context = innerContext
          if (effectiveExample !== undefined) meta.example = effectiveExample
          if (meta.context !== undefined || meta.example !== undefined) {
            result.set(dotPath, meta)
          }
        } else {
          // Nested object — recurse
          walk(value as Record<string, unknown>, currentPath, nodeContext)
        }
      } else if (typeof value === 'string') {
        // Simple string leaf — inherits parent context
        if (nodeContext !== undefined) {
          result.set(dotPath, { ...(result.get(dotPath) ?? {}), context: nodeContext })
        }
      }
    }
  }

  // Only walk if there are nested objects
  for (const [key, value] of Object.entries(parsed)) {
    if (key.startsWith('$') || key.endsWith('.$context') || key.endsWith('.$example')) continue
    if (isPlainObject(value)) {
      walk(value as Record<string, unknown>, [key], undefined)
    }
  }

  return result
}

function resolveNodeContext(
  obj: Record<string, unknown>,
  parentContext: string | undefined,
  separator: string,
): string | undefined {
  if ('$contextOverride' in obj && typeof obj.$contextOverride === 'string') {
    return (obj.$contextOverride as string).trimEnd()
  }
  if ('$context' in obj && typeof obj.$context === 'string') {
    const ctx = (obj.$context as string).trimEnd()
    return parentContext ? `${parentContext}${separator}${ctx}` : ctx
  }
  return parentContext
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasPluralOrGenderKeys(obj: Record<string, unknown>): boolean {
  const pluralGender = ['$zero', '$one', '$two', '$few', '$many', '$other', '$male', '$female', '$neutral']
  return Object.keys(obj).some(k => pluralGender.includes(k))
}

export function resolveContexts(
  entries: TranslationEntry[],
  parsed: Record<string, unknown>,
  config: ContextResolverConfig,
): TranslationEntry[] {
  const contextMap = buildContextMap(parsed, config.contextSeparator)

  return entries.map((entry) => {
    // Build the full dotted key from namespace-less baseKey or key
    const lookupKey = entry.baseKey
    const meta = contextMap.get(lookupKey)

    if (!meta) return entry

    const updated = { ...entry }
    if (meta.context !== undefined) updated.context = meta.context
    if (meta.example !== undefined) updated.example = meta.example
    return updated
  })
}
