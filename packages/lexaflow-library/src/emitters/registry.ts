import type { OutputEmitter } from '../types/emitter.js'
import type { OutputConfig } from '../types/config.js'
import { VueI18nEmitter } from './vue-i18n.js'
import { I18nextEmitter } from './i18next.js'
import { NuxtI18nEmitter } from './nuxt-i18n.js'

const SUPPORTED_FORMATS = ['vue-i18n', 'i18next', 'nuxt-i18n'] as const

export function resolveEmitter(format: string, output?: Partial<OutputConfig>): OutputEmitter {
  switch (format) {
    case 'vue-i18n':
      return new VueI18nEmitter({
        indent: output?.indent,
        namespaceMode: output?.namespaceMode,
        path: output?.path,
        sortKeys: output?.sortKeys,
        flatKeys: output?.flatKeys,
      })
    case 'i18next':
      return new I18nextEmitter({
        indent: output?.indent,
        namespaceMode: output?.namespaceMode,
        path: output?.path,
        sortKeys: output?.sortKeys,
      })
    case 'nuxt-i18n':
      return new NuxtI18nEmitter({
        indent: output?.indent,
        namespaceMode: output?.namespaceMode,
        path: output?.path,
        sortKeys: output?.sortKeys,
        flatKeys: output?.flatKeys,
      })
    default:
      throw new Error(
        `Unknown output format "${format}". Supported formats: ${SUPPORTED_FORMATS.join(', ')}`,
      )
  }
}
