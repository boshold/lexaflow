import type * as deepl from 'deepl-node'
import { ConfigError } from '../../core/errors.js'

const COMMON_CODES = [
  'ace', 'af', 'an', 'ar', 'as', 'ay', 'az', 'ba', 'be', 'bg', 'bho', 'bn', 'br', 'bs', 'ca', 'ceb', 'ckb', 'cs', 'cy', 'da', 'de',
  'el', 'eo', 'es', 'et', 'eu', 'fa', 'fi', 'fr', 'ga', 'gl', 'gn', 'gom', 'gu', 'ha', 'he', 'hi', 'hr', 'ht', 'hu', 'hy', 'id', 'ig',
  'is', 'it', 'ja', 'jv', 'ka', 'kk', 'kmr', 'ko', 'ky', 'la', 'lb', 'lmo', 'ln', 'lt', 'lv', 'mai', 'mg', 'mi', 'mk', 'ml', 'mn', 'mr',
  'ms', 'mt', 'my', 'nb', 'ne', 'nl', 'oc', 'om', 'pa', 'pag', 'pam', 'pl', 'prs', 'ps', 'qu', 'ro', 'ru', 'sa', 'scn', 'sk', 'sl', 'sq',
  'sr', 'st', 'su', 'sv', 'sw', 'ta', 'te', 'tg', 'th', 'tk', 'tl', 'tn', 'tr', 'ts', 'tt', 'uk', 'ur', 'uz', 'vi', 'wo', 'xh', 'yi',
  'yue', 'zh', 'zu',
] as const satisfies readonly deepl.SourceLanguageCode[]

const SOURCE_CODES: ReadonlySet<string> = new Set<deepl.SourceLanguageCode>([...COMMON_CODES, 'en', 'pt'])
const TARGET_CODES: ReadonlySet<string> = new Set<deepl.TargetLanguageCode>(COMMON_CODES)

/** Regions that write British English */
const BRITISH_ENGLISH = new Set(['gb', 'uk', 'au', 'nz', 'ie', 'za', 'in', 'ca', 'sg', 'hk', 'mt', 'pk', 'ng', 'ke'])
const TRADITIONAL_CHINESE = new Set(['tw', 'hk', 'mo'])
const EUROPEAN_SPANISH = new Set(['es', 'gq'])
const SWISS_GERMAN = new Set(['ch', 'li'])

function subtags(locale: string): { language: string; script?: string; region?: string } {
  const [language = '', ...rest] = locale.toLowerCase().split(/[-_]/)
  return {
    language,
    script: rest.find(part => part.length === 4),
    region: rest.find(part => part.length === 2 || /^\d{3}$/.test(part)),
  }
}

function isSourceCode(code: string): code is deepl.SourceLanguageCode {
  return SOURCE_CODES.has(code)
}

function isTargetCode(code: string): code is deepl.TargetLanguageCode {
  return TARGET_CODES.has(code)
}

export function toDeepLSource(locale: string): deepl.SourceLanguageCode {
  const { language } = subtags(locale)
  if (isSourceCode(language)) return language
  throw new ConfigError(`DeepL does not support source locale "${locale}"`)
}

/** Nearest DeepL target variant: regional English, Portuguese, Spanish, French, German and Chinese get their own code */
export function toDeepLTarget(locale: string): deepl.TargetLanguageCode {
  const { language, script, region } = subtags(locale)
  switch (language) {
    case 'en': return region !== undefined && BRITISH_ENGLISH.has(region) ? 'en-GB' : 'en-US'
    case 'pt': return region === 'br' ? 'pt-BR' : 'pt-PT'
    case 'zh': return script === 'hant' || (script === undefined && region !== undefined && TRADITIONAL_CHINESE.has(region)) ? 'zh-HANT' : 'zh-HANS'
    case 'es': return region === undefined || EUROPEAN_SPANISH.has(region) ? 'es' : 'es-419'
    case 'fr': return region === 'ca' ? 'fr-CA' : 'fr'
    case 'de': return region !== undefined && SWISS_GERMAN.has(region) ? 'de-CH' : 'de'
    case 'no': return 'nb'
  }
  if (isTargetCode(language)) return language
  throw new ConfigError(`DeepL does not support target locale "${locale}"`)
}
