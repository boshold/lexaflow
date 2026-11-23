import type { TranslatedEntry, TranslationEntry, PluralForm, ContextVariant } from '../types/entry.js'
import type { OutputEmitter, OutputInterpolationConfig } from '../types/emitter.js'
import { setNestedKey, sortObjectKeys, flattenObject } from './utils.js'
import { OUTPUT_PATH_PRESETS, renderPathPattern } from '../utils/path-pattern.js'
import { isPlainRecord } from '../utils/object.js'

export interface I18nextEmitterOptions {
  indent?: number
  namespaceMode?: 'merge' | 'separate'
  /** Output path pattern; overrides the `namespaceMode` preset */
  path?: string
  sortKeys?: boolean
}

const PLURAL_SUFFIXES: PluralForm[] = ['zero', 'one', 'two', 'few', 'many', 'other']
const VARIANT_SUFFIXES: ContextVariant[] = ['male', 'female', 'neutral']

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
  private readonly pathPattern: string
  private readonly sortKeys: boolean

  constructor(options: I18nextEmitterOptions = {}) {
    this.indent = options.indent ?? 2
    this.namespaceMode = options.namespaceMode ?? 'merge'
    this.pathPattern = options.path ?? OUTPUT_PATH_PRESETS[this.namespaceMode]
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
    const parsed: unknown = JSON.parse(content)
    if (!isPlainRecord(parsed)) throw new Error('Translation file root must be a JSON object')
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
    return renderPathPattern(this.pathPattern, { outputDir, locale, namespace })
  }

  getInterpolationConfig(): OutputInterpolationConfig {
    return { prefix: '{{', suffix: '}}' }
  }
}
