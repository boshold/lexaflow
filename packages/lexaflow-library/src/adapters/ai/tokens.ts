import type { Encoding, Tokenizer as TokenizerType } from 'ai-tokenizer'
import { createLogger } from '../../utils/logger.js'

const logger = createLogger('ai')
let tokenizer: Promise<TokenizerType | null> | undefined

async function loadTokenizer(): Promise<TokenizerType | null> {
  try {
    const [{ Tokenizer }, encoding] = await Promise.all([
      import('ai-tokenizer'),
      import('ai-tokenizer/encoding/o200k_base'),
    ])
    return new Tokenizer(encoding satisfies Encoding)
  } catch (error) {
    logger.warn(`Token counter unavailable (${error instanceof Error ? error.message : String(error)}); cost estimates count characters / 4 and may be off`)
    return null
  }
}

export async function countTokens(text: string): Promise<number> {
  tokenizer ??= loadTokenizer()
  return (await tokenizer)?.count(text) ?? Math.ceil(text.length / 4)
}
