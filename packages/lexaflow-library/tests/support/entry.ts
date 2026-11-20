import type { TranslationEntry } from '../../src/types/entry.js'

/** An entry whose `baseKey` defaults to its key, as the source catalog sets it for a plain message */
export function testEntry(input: Omit<TranslationEntry, 'baseKey'> & { baseKey?: string | undefined }): TranslationEntry {
  return { ...input, baseKey: input.baseKey ?? input.key }
}
