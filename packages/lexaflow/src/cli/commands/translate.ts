import { createRuntimeHandlers } from '../grouped-runtime.js'
import type { TranslateCliOptions } from '../../options.js'

export async function translateHandler(opts: TranslateCliOptions): Promise<number> {
  return createRuntimeHandlers({ json: opts.json }).translate(opts)
}
