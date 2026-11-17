import { createRuntimeHandlers } from '../grouped-runtime.js'
import type { GlobalOptions } from '../../options.js'
export { DEFAULT_QA_LIMIT, LEFTOVER_WORDS_LIMIT, renderQaSummary, renderLeftoverWords } from '../qa-report.js'

export interface QaCliOptions extends GlobalOptions {
  locales?: string
  keys?: string
  json?: boolean
  limit?: string
  all?: boolean
  baseline?: string
  writeBaseline?: string
  since?: string
  includeReviewed?: boolean
}

export async function qaHandler(opts: QaCliOptions): Promise<number> {
  return createRuntimeHandlers({ json: opts.json }).qa(opts)
}
