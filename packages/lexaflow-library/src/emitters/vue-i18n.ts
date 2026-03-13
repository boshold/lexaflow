import type { TranslatedEntry, TranslationEntry, PluralForm } from '../types/entry.js'
import type { OutputEmitter, OutputInterpolationConfig } from '../types/emitter.js'
import { setNestedKey, sortObjectKeys, flattenObject } from './utils.js'

interface VueI18nEmitterOptions {
  indent?: number
  namespaceMode?: 'merge' | 'separate'
  sortKeys?: boolean
  flatKeys?: boolean
}

const PLURAL_ORDER: PluralForm[] = ['zero', 'one', 'two', 'few', 'many', 'other']

export class VueI18nEmitter implements OutputEmitter {
  readonly name = 'vue-i18n'
  private readonly indent: number
  private readonly namespaceMode: 'merge' | 'separate'
  private readonly sortKeys: boolean
  private readonly flatKeys: boolean

  constructor(options: VueI18nEmitterOptions = {}) {
    this.indent = options.indent ?? 2
    this.namespaceMode = options.namespaceMode ?? 'merge'
    this.sortKeys = options.sortKeys ?? true
    this.flatKeys = options.flatKeys ?? false
  }

  emit(entries: TranslatedEntry[], _locale: string, _namespace: string): string {
    if (entries.length === 0) {
      return '{}\n'
    }

    // Group plural forms by baseKey
    const pluralGroups = new Map<string, Map<PluralForm, string>>()
    const simpleEntries: TranslatedEntry[] = []
    const variantEntries = new Map<string, Map<string, string>>()

    for (const entry of entries) {
      if (entry.pluralForm) {
        const existing = pluralGroups.get(entry.baseKey) ?? new Map<PluralForm, string>()
        existing.set(entry.pluralForm, entry.translatedValue)
        pluralGroups.set(entry.baseKey, existing)
      } else if (entry.contextVariant) {
        const existing = variantEntries.get(entry.baseKey) ?? new Map<string, string>()
        existing.set(entry.contextVariant, entry.translatedValue)
        variantEntries.set(entry.baseKey, existing)
      } else {
        simpleEntries.push(entry)
      }
    }

    const obj: Record<string, unknown> = {}

    const setKey = this.flatKeys
      ? (o: Record<string, unknown>, k: string, v: string) => { o[k] = v }
      : setNestedKey

    // Simple entries
    for (const entry of simpleEntries) {
      setKey(obj, entry.baseKey, entry.translatedValue)
    }

    // Plural entries → pipe format
    for (const [baseKey, forms] of pluralGroups) {
      const parts: string[] = []
      for (const form of PLURAL_ORDER) {
        const value = forms.get(form)
        if (value !== undefined) {
          parts.push(value)
        }
      }
      setKey(obj, baseKey, parts.join(' | '))
    }

    // Context variant entries → separate keys
    for (const [baseKey, variants] of variantEntries) {
      for (const [variant, value] of variants) {
        setKey(obj, `${baseKey}.${variant}`, value)
      }
    }

    let sorted: Record<string, unknown> = obj
    if (this.sortKeys) {
      sorted = this.flatKeys
        ? Object.fromEntries(Object.entries(obj).sort(([a], [b]) => a.localeCompare(b)))
        : sortObjectKeys(obj)
    }
    return JSON.stringify(sorted, null, this.indent) + '\n'
  }

  parse(content: string, _locale: string): TranslationEntry[] {
    const parsed = JSON.parse(content) as Record<string, unknown>
    const flat = flattenObject(parsed)
    return flat.map(({ key, value }) => ({
      key,
      namespace: '',
      value,
      baseKey: key,
    }))
  }

  getOutputPath(outputDir: string, locale: string, namespace: string): string {
    if (this.namespaceMode === 'separate') {
      return `${outputDir}/${locale}/${namespace}.json`
    }
    return `${outputDir}/${locale}.json`
  }

  getInterpolationConfig(): OutputInterpolationConfig {
    return {
      prefix: '{',
      suffix: '}',
      escapeLiteral: (text) => text.replace(/[{}]/g, (ch) => ch === '{' ? "{'{'}" : "{'}'}"),
    }
  }
}
