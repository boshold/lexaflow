import { createRuntimeHandlers } from '../grouped-runtime.js'
import type { GlobalOptions } from '../../options.js'

export interface ImportCliOptions extends GlobalOptions {
  format: string
  input: string
  output: string
  locale?: string
}

export async function importHandler(opts: ImportCliOptions): Promise<number> {
  return createRuntimeHandlers({ json: opts.json }).import(opts)
}
