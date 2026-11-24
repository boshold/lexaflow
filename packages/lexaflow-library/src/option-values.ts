import type { QaCheck } from './types/qa.js'

export const AI_PROVIDER_NAMES = ['google', 'mistral', 'anthropic', 'openai', 'claude-code', 'codex'] as const

/** Checks whose findings `review` sends: the text checks, `leftover` and `inconsistent` */
export const REVIEW_CHECKS = ['glossary', 'unchanged', 'length', 'capitalization', 'encoding', 'script', 'alphabet', 'leftover', 'inconsistent', 'plural-forms', 'quotes', 'invisible'] as const satisfies readonly QaCheck[]
