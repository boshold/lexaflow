import type { TranslatedEntry, TranslationEntry } from '../types/entry.js'
import type { OutputEmitter, OutputInterpolationConfig } from '../types/emitter.js'
import { VueI18nEmitter } from './vue-i18n.js'
import { escapeVueI18nLiteral } from './utils.js'

export interface NuxtI18nEmitterOptions {
  indent?: number
  namespaceMode?: 'merge' | 'separate'
  path?: string
  sortKeys?: boolean
  flatKeys?: boolean
}

export class NuxtI18nEmitter implements OutputEmitter {
  readonly name = 'nuxt-i18n'
  private readonly delegate: VueI18nEmitter
  private readonly namespaceMode: 'merge' | 'separate'

  constructor(options: NuxtI18nEmitterOptions = {}) {
    this.namespaceMode = options.namespaceMode ?? 'separate'
    this.delegate = new VueI18nEmitter({
      indent: options.indent,
      namespaceMode: this.namespaceMode,
      ...(options.path === undefined ? {} : { path: options.path }),
      sortKeys: options.sortKeys,
      flatKeys: options.flatKeys,
    })
  }

  emit(entries: TranslatedEntry[], locale: string, namespace: string): string {
    return this.delegate.emit(entries, locale, namespace)
  }

  parse(content: string, locale: string, expectedEntries?: TranslationEntry[]): TranslationEntry[] {
    return this.delegate.parse(content, locale, expectedEntries)
  }

  getOutputPath(outputDir: string, locale: string, namespace: string): string {
    return this.delegate.getOutputPath(outputDir, locale, namespace)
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
