import type { TranslateOptions } from '@bosdev/lexaflow-library'

export interface GlobalOptions {
  config?: string
  ci?: boolean
  dry?: boolean
  provider?: string
  verbose?: boolean
  quiet?: boolean
}

export interface TranslateCliOptions extends GlobalOptions {
  locales?: string
  keys?: string
  force?: boolean
  prune?: boolean
  watch?: boolean
}

export function toTranslateOptions(opts: TranslateCliOptions): TranslateOptions {
  return {
    dry: opts.dry,
    ci: opts.ci,
    force: opts.force,
    prune: opts.prune,
    locales: opts.locales ? opts.locales.split(',').map((l) => l.trim()) : undefined,
    keys: opts.keys,
  }
}
