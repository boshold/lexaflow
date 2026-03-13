import type * as deepl from 'deepl-node'

const TARGET_LOCALE_MAP = new Map<string, string>([
  ['pt-br', 'PT-BR'], ['pt-pt', 'PT-PT'], ['pt', 'PT-PT'],
  ['en-us', 'EN-US'], ['en-gb', 'EN-GB'], ['en', 'EN-US'],
  ['zh-hans', 'ZH-HANS'], ['zh-hant', 'ZH-HANT'], ['zh', 'ZH-HANS'],
])

export function toDeepLSource(locale: string): deepl.SourceLanguageCode {
  return locale.split('-')[0]!.toUpperCase() as deepl.SourceLanguageCode
}

export function toDeepLTarget(locale: string): deepl.TargetLanguageCode {
  const mapped = TARGET_LOCALE_MAP.get(locale.toLowerCase())
  if (mapped) return mapped as deepl.TargetLanguageCode
  return locale.split('-')[0]!.toUpperCase() as deepl.TargetLanguageCode
}
