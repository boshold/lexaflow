import { createRuntimeHandlers } from '../grouped-runtime.js'
import type { GlobalOptions } from '../../options.js'

export async function validateHandler(opts: GlobalOptions): Promise<number> {
  return createRuntimeHandlers({ json: opts.json }).validate(opts)
}
