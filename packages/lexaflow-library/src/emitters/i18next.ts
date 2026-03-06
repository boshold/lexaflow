import type { TranslatedEntry } from '../types/entry.js'
import type { TranslationEntry, PluralForm, ContextVariant } from '../types/entry.js'
import type { OutputEmitter, OutputInterpolationConfig } from '../types/emitter.js'

interface I18nextEmitterOptions {
  indent?: number
  namespaceMode?: 'merge' | 'separate'
  sortKeys?: boolean
}

const PLURAL_SUFFIXES: PluralForm[] = ['zero', 'one', 'two', 'few', 'many', 'other']
const VARIANT_SUFFIXES: ContextVariant[] = ['male', 'female', 'neutral']

function setNestedKey(obj: Record<string, unknown>, key: string, value: string): void {
  const parts = key.split('.')
  let current = obj
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i]!
    if (!(part in current) || typeof current[part] !== 'object' || current[part] === null) {
      current[part] = {}
    }
    current = current[part] as Record<string, unknown>
  }
  current[parts[parts.length - 1]!] = value
}

function sortObjectKeys(obj: Record<string, unknown>): Record<string, unknown> {
  const sorted: Record<string, unknown> = {}
  for (const key of Object.keys(obj).sort()) {
    const value = obj[key]
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      sorted[key] = sortObjectKeys(value as Record<string, unknown>)
    } else {
      sorted[key] = value
    }
  }
  return sorted
}

function flattenObject(
  obj: Record<string, unknown>,
  prefix = '',
): Array<{ key: string; value: string }> {
  const result: Array<{ key: string; value: string }> = []
  for (const [key, value] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${key}` : key
    if (typeof value === 'string') {
      result.push({ key: fullKey, value })
    } else if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      result.push(...flattenObject(value as Record<string, unknown>, fullKey))
    }
  }
  return result
}

function parseSuffix(key: string): {
  baseKey: string
  pluralForm?: PluralForm
  contextVariant?: ContextVariant
} {
  // Try variant + plural combo: _male_one, _female_other, etc.
  for (const variant of VARIANT_SUFFIXES) {
    for (const plural of PLURAL_SUFFIXES) {
      const suffix = `_${variant}_${plural}`
      if (key.endsWith(suffix)) {
        return {
          baseKey: key.slice(0, -suffix.length),
          pluralForm: plural,
          contextVariant: variant,
        }
      }
    }
  }

  // Try plural only: _one, _other, etc.
  for (const plural of PLURAL_SUFFIXES) {
    const suffix = `_${plural}`
    if (key.endsWith(suffix)) {
      return { baseKey: key.slice(0, -suffix.length), pluralForm: plural }
    }
  }

  // Try variant only: _male, _female, _neutral
  for (const variant of VARIANT_SUFFIXES) {
    const suffix = `_${variant}`
    if (key.endsWith(suffix)) {
      return { baseKey: key.slice(0, -suffix.length), contextVariant: variant }
    }
  }

  return { baseKey: key }
}

export class I18nextEmitter implements OutputEmitter {
  readonly name = 'i18next'
  private readonly indent: number
  private readonly namespaceMode: 'merge' | 'separate'
  private readonly sortKeys: boolean

  constructor(options: I18nextEmitterOptions = {}) {
    this.indent = options.indent ?? 2
    this.namespaceMode = options.namespaceMode ?? 'merge'
    this.sortKeys = options.sortKeys ?? true
  }

  emit(entries: TranslatedEntry[], _locale: string, _namespace: string): string {
    if (entries.length === 0) {
      return '{}\n'
    }

    const obj: Record<string, unknown> = {}

    for (const entry of entries) {
      let emitKey = entry.baseKey

      // Context variant suffix comes first
      if (entry.contextVariant) {
        emitKey = `${emitKey}_${entry.contextVariant}`
      }

      // Plural suffix comes after variant
      if (entry.pluralForm) {
        emitKey = `${emitKey}_${entry.pluralForm}`
      }

      setNestedKey(obj, emitKey, entry.translatedValue)
    }

    const sorted = this.sortKeys ? sortObjectKeys(obj) : obj
    return JSON.stringify(sorted, null, this.indent) + '\n'
  }

  parse(content: string, _locale: string): TranslationEntry[] {
    const parsed = JSON.parse(content) as Record<string, unknown>
    const flat = flattenObject(parsed)

    return flat.map(({ key, value }) => {
      const { baseKey, pluralForm, contextVariant } = parseSuffix(key)
      const entry: TranslationEntry = {
        key,
        namespace: '',
        value,
        baseKey,
      }
      if (pluralForm) entry.pluralForm = pluralForm
      if (contextVariant) entry.contextVariant = contextVariant
      return entry
    })
  }

  getOutputPath(outputDir: string, locale: string, namespace: string): string {
    if (this.namespaceMode === 'separate') {
      return `${outputDir}/${locale}/${namespace}.json`
    }
    return `${outputDir}/${locale}.json`
  }

  getInterpolationConfig(): OutputInterpolationConfig {
    return { prefix: '{{', suffix: '}}' }
  }
}
