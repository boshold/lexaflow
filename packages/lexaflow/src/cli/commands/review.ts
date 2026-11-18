import { createRuntimeHandlers } from '../grouped-runtime.js'
import type { GlobalOptions } from '../../options.js'

export interface ReviewCliOptions extends GlobalOptions {
  locales?: string
  keys?: string
  checks?: string
  baseline?: string
  json?: boolean
  nonInteractive?: boolean
  maxCost?: string
  recheck?: boolean
  minSeverity?: string
}

export async function reviewHandler(opts: ReviewCliOptions): Promise<number> {
  return createRuntimeHandlers({ json: opts.json }).review(opts)
}
