import type { TranslatedEntry, TranslationEntry, PluralForm } from '../types/entry.js'
import type { OutputEmitter, OutputInterpolationConfig } from '../types/emitter.js'
import { escapeVueI18nLiteral, setNestedKey, sortObjectKeys, flattenObject } from './utils.js'
import { compareCodeUnits } from '../utils/compare.js'
import { OUTPUT_PATH_PRESETS, renderPathPattern } from '../utils/path-pattern.js'
import { isPlainRecord } from '../utils/object.js'

export interface VueI18nEmitterOptions {
  indent?: number
  namespaceMode?: 'merge' | 'separate'
  /** Output path pattern; overrides the `namespaceMode` preset */
  path?: string
  sortKeys?: boolean
  flatKeys?: boolean
}

const PLURAL_ORDER: PluralForm[] = ['zero', 'one', 'two', 'few', 'many', 'other']

export class VueI18nEmitter implements OutputEmitter {
  readonly name = 'vue-i18n'
  private readonly indent: number
  private readonly namespaceMode: 'merge' | 'separate'
  private readonly pathPattern: string
  private readonly sortKeys: boolean
  private readonly flatKeys: boolean

  constructor(options: VueI18nEmitterOptions = {}) {
    this.indent = options.indent ?? 2
    this.namespaceMode = options.namespaceMode ?? 'merge'
    this.pathPattern = options.path ?? OUTPUT_PATH_PRESETS[this.namespaceMode]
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
        ? Object.fromEntries(Object.entries(obj).sort(([a], [b]) => compareCodeUnits(a, b)))
        : sortObjectKeys(obj)
    }
    return JSON.stringify(sorted, null, this.indent) + '\n'
  }

  parse(
    content: string,
    _locale: string,
    expectedEntries: TranslationEntry[] = [],
  ): TranslationEntry[] {
    const parsed: unknown = JSON.parse(content)
    if (!isPlainRecord(parsed)) throw new Error('Translation file root must be a JSON object')
    const flat = flattenObject(parsed)
    const expectedPlurals = new Map<string, TranslationEntry[]>()
    const expectedVariants = new Map<string, TranslationEntry>()

    for (const entry of expectedEntries) {
      if (entry.pluralForm) {
        const group = expectedPlurals.get(entry.baseKey) ?? []
        group.push(entry)
        expectedPlurals.set(entry.baseKey, group)
      } else if (entry.contextVariant) {
        expectedVariants.set(`${entry.baseKey}.${entry.contextVariant}`, entry)
      }
    }

    for (const entries of expectedPlurals.values()) {
      entries.sort((a, b) =>
        PLURAL_ORDER.indexOf(a.pluralForm!) - PLURAL_ORDER.indexOf(b.pluralForm!),
      )
    }

    const entries: TranslationEntry[] = []
    for (const { key, value } of flat) {
      const pluralEntries = expectedPlurals.get(key)
      if (pluralEntries) {
        const parts = value.split(' | ')
        const sourceEntries = pluralEntries.filter(entry => !entry.generated)
        const matchedEntries = parts.length === pluralEntries.length
          ? pluralEntries
          : sourceEntries.length < pluralEntries.length && parts.length === sourceEntries.length
            ? sourceEntries
            : undefined
        if (!matchedEntries) continue
        entries.push(...matchedEntries.map((entry, index) => ({ ...entry, value: parts[index]! })))
        continue
      }

      const variantEntry = expectedVariants.get(key)
      if (variantEntry) {
        entries.push({ ...variantEntry, value })
        continue
      }

      entries.push({ key, namespace: '', value, baseKey: key })
    }
    return entries
  }

  getOutputPath(outputDir: string, locale: string, namespace: string): string {
    return renderPathPattern(this.pathPattern, { outputDir, locale, namespace })
  }

  getInterpolationConfig(): OutputInterpolationConfig {
    return {
      prefix: '{',
      suffix: '}',
      escapeLiteral: escapeVueI18nLiteral,
      protectVueI18nSyntax: true,
      pipePlurals: true,
    }
  }
}
