import { createRuntimeHandlers } from '../grouped-runtime.js'
import type { GlobalOptions } from '../../options.js'

export interface AdoptCliOptions extends GlobalOptions {
  locales?: string
  resetLock?: boolean
}

export async function adoptHandler(opts: AdoptCliOptions): Promise<number> {
  return createRuntimeHandlers({ json: opts.json }).adopt(opts)
}
