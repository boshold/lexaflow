import { createRuntimeHandlers, withCliExecutionControl } from '../grouped-runtime.js'
import type { TranslateCliOptions } from '../../options.js'

export async function translateHandler(opts: TranslateCliOptions): Promise<number> {
  return withCliExecutionControl(executionControl => createRuntimeHandlers({ json: opts.json, executionControl }).translate(opts))
}
