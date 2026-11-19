import type { ContextVariant, PluralForm, TranslationEntry } from '../types/entry.js'

const PLURAL_FORMS = new Set<string>(['$zero', '$one', '$two', '$few', '$many', '$other'])
const VARIANT_FORMS = new Set<string>(['$male', '$female', '$neutral'])
const METADATA_KEYS = new Set<string>([
  '$value',
  '$context',
  '$contextOverride',
  '$example',
  '$note',
  '$maxLength',
  '$raw',
  '$countMessage',
])

function isKnownDollarKey(key: string): boolean {
  if (METADATA_KEYS.has(key) || PLURAL_FORMS.has(key) || VARIANT_FORMS.has(key)) return true
  // Check combo: $variant.$plural
  const dotIdx = key.indexOf('.')
  if (dotIdx !== -1) {
    const first = key.slice(0, dotIdx)
    const second = key.slice(dotIdx + 1)
    if (VARIANT_FORMS.has(first) && PLURAL_FORMS.has(second)) return true
  }
  return false
}

function flatSuffixPrePass(parsed: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  const metadata = new Map<string, Record<string, unknown>>()

  for (const [key, value] of Object.entries(parsed)) {
    const dollarIdx = key.indexOf('.$')
    if (dollarIdx !== -1) {
      const baseKey = key.slice(0, dollarIdx)
      const metaKey = key.slice(dollarIdx + 1)
      if (!metadata.has(baseKey)) metadata.set(baseKey, {})
      metadata.get(baseKey)![metaKey] = value
    } else {
      result[key] = value
    }
  }

  for (const [baseKey, meta] of metadata) {
    const existing = result[baseKey]
    if (typeof existing === 'string') {
      result[baseKey] = { $value: existing, ...meta }
    } else if (typeof existing === 'object' && existing !== null) {
      Object.assign(existing as Record<string, unknown>, meta)
    } else {
      result[baseKey] = { ...meta }
    }
  }

  return result
}

function walk(
  obj: Record<string, unknown>,
  prefix: string,
  namespace: string,
  errors: string[],
): TranslationEntry[] {
  const entries: TranslationEntry[] = []

  for (const [key, value] of Object.entries(obj)) {
    if (key.startsWith('$')) continue

    const fullKey = prefix ? `${prefix}.${key}` : key

    if (typeof value === 'string') {
      entries.push({ key: fullKey, namespace, value, baseKey: fullKey })
    } else if (typeof value === 'object' && value !== null) {
      const node = value as Record<string, unknown>
      entries.push(...processNode(fullKey, node, namespace, errors))
    }
  }

  return entries
}

function processNode(
  fullKey: string,
  node: Record<string, unknown>,
  namespace: string,
  errors: string[],
): TranslationEntry[] {
  const entries: TranslationEntry[] = []

  const context = typeof node.$context === 'string' ? node.$context : undefined
  const contextOverride =
    typeof node.$contextOverride === 'string' ? node.$contextOverride : undefined
  const example = typeof node.$example === 'string' ? node.$example : undefined
  const note = typeof node.$note === 'string' ? node.$note : undefined
  const maxLength =
    typeof node.$maxLength === 'number' && Number.isInteger(node.$maxLength) && node.$maxLength > 0
      ? node.$maxLength
      : undefined
  const isRaw = node.$raw === true
  const hasValue = '$value' in node
  const valueStr = typeof node.$value === 'string' ? node.$value : undefined

  if ('$note' in node && note === undefined) {
    errors.push(`Invalid $note at "${fullKey}": expected string`)
  }
  if ('$maxLength' in node && maxLength === undefined) {
    errors.push(`Invalid $maxLength at "${fullKey}": expected positive integer`)
  }
  if ('$countMessage' in node && typeof node.$countMessage !== 'boolean') {
    errors.push(`Invalid $countMessage at "${fullKey}": expected boolean`)
  }

  // Collect plural, variant, and combo keys
  const plurals: { form: PluralForm; value: string }[] = []
  const variants: { variant: ContextVariant; value: string }[] = []
  const combos: { variant: ContextVariant; plural: PluralForm; value: string }[] = []
  const childKeys: string[] = []

  for (const [k, v] of Object.entries(node)) {
    if (k.startsWith('$')) {
      if (PLURAL_FORMS.has(k) && typeof v === 'string') {
        plurals.push({ form: k.slice(1) as PluralForm, value: v })
      } else if (VARIANT_FORMS.has(k) && typeof v === 'string') {
        variants.push({ variant: k.slice(1) as ContextVariant, value: v })
      } else if (k.includes('.')) {
        const dotIdx = k.indexOf('.')
        const first = k.slice(0, dotIdx)
        const second = k.slice(dotIdx + 1)
        if (VARIANT_FORMS.has(first) && PLURAL_FORMS.has(second) && typeof v === 'string') {
          combos.push({
            variant: first.slice(1) as ContextVariant,
            plural: second.slice(1) as PluralForm,
            value: v,
          })
        } else if (!isKnownDollarKey(k)) {
          errors.push(`Unknown $-key "${k}" at "${fullKey}"`)
        }
      } else if (!METADATA_KEYS.has(k)) {
        errors.push(`Unknown $-key "${k}" at "${fullKey}"`)
      }
    } else {
      childKeys.push(k)
    }
  }

  const isLeaf = hasValue || plurals.length > 0 || variants.length > 0 || combos.length > 0
  const entryContext = contextOverride ?? context

  if (hasValue && valueStr !== undefined) {
    entries.push({
      key: fullKey,
      namespace,
      value: valueStr,
      baseKey: fullKey,
      ...(entryContext && { context: entryContext }),
      ...(example && { example }),
      ...(note !== undefined && { note }),
      ...(maxLength !== undefined && { maxLength }),
      ...(isRaw && { isRaw: true }),
    })
  }

  for (const plural of plurals) {
    entries.push({
      key: fullKey,
      namespace,
      value: plural.value,
      pluralForm: plural.form,
      baseKey: fullKey,
      ...(entryContext && { context: entryContext }),
      ...(example && { example }),
      ...(note !== undefined && { note }),
      ...(maxLength !== undefined && { maxLength }),
      ...(isRaw && { isRaw: true }),
    })
  }

  for (const variant of variants) {
    entries.push({
      key: fullKey,
      namespace,
      value: variant.value,
      contextVariant: variant.variant,
      baseKey: fullKey,
      ...(entryContext && { context: entryContext }),
      ...(example && { example }),
      ...(note !== undefined && { note }),
      ...(maxLength !== undefined && { maxLength }),
      ...(isRaw && { isRaw: true }),
    })
  }

  for (const combo of combos) {
    entries.push({
      key: fullKey,
      namespace,
      value: combo.value,
      pluralForm: combo.plural,
      contextVariant: combo.variant,
      baseKey: fullKey,
      ...(entryContext && { context: entryContext }),
      ...(example && { example }),
      ...(note !== undefined && { note }),
      ...(maxLength !== undefined && { maxLength }),
      ...(isRaw && { isRaw: true }),
    })
  }

  // Recurse into non-$ children if this is a branch (or a mixed node)
  if (!isLeaf || childKeys.length > 0) {
    for (const ck of childKeys) {
      const childFullKey = `${fullKey}.${ck}`
      const childVal = node[ck]

      if (typeof childVal === 'string') {
        entries.push({ key: childFullKey, namespace, value: childVal, baseKey: childFullKey })
      } else if (typeof childVal === 'object' && childVal !== null) {
        entries.push(
          ...processNode(childFullKey, childVal as Record<string, unknown>, namespace, errors),
        )
      }
    }
  }

  return entries
}

export function normalizeSource(
  parsed: Record<string, unknown>,
  namespace: string,
): TranslationEntry[] {
  const grouped = flatSuffixPrePass(parsed)
  const errors: string[] = []
  const entries = walk(grouped, '', namespace, errors)

  if (errors.length > 0) {
    throw new Error(`Normalization errors:\n${errors.join('\n')}`)
  }

  return entries
}
