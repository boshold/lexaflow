import { createLogger } from '../../utils/logger.js'

type TokenCounter = (text: string) => number

const logger = createLogger('ai')
let tokenizer: Promise<TokenCounter | null> | undefined

async function loadTokenizer(): Promise<TokenCounter | null> {
  try {
    const { countTokens: count } = await import('gpt-tokenizer/encoding/o200k_base')
    const options = { disallowedSpecial: new Set<string>() }
    return text => count(text, options)
  } catch (error) {
    logger.warn(`Token counter unavailable (${error instanceof Error ? error.message : String(error)}); cost estimates count characters / 4 and may be off`)
    return null
  }
}

export async function countTokens(text: string): Promise<number> {
  tokenizer ??= loadTokenizer()
  return (await tokenizer)?.(text) ?? Math.ceil(text.length / 4)
}
