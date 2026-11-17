import { createRuntimeHandlers } from '../grouped-runtime.js'
import type { GlobalOptions } from '../../options.js'

export interface StatusCliOptions extends GlobalOptions {
  json?: boolean
  locales?: string
}

export async function statusHandler(opts: StatusCliOptions): Promise<number> {
  return createRuntimeHandlers({ json: opts.json }).status(opts)
}
