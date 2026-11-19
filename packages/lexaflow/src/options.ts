import type { GroupHumanEdits, GroupTranslationMode, GroupTranslateOptions } from '@bosdev/lexaflow-library'

export interface GlobalOptions {
  json?: boolean
  config?: string
  ci?: boolean
  dry?: boolean
  provider?: string
  verbose?: boolean
  quiet?: boolean
}

export interface TranslateCliOptions extends GlobalOptions {
  mode?: GroupTranslationMode
  humanEdits?: GroupHumanEdits
  check?: boolean
  nonInteractive?: boolean
  locales?: string
  keys?: string
  force?: boolean
  includeAdopted?: boolean
  resetLock?: boolean
  prune?: boolean
  watch?: boolean
  maxCost?: string
  aiProvider?: string
  aiModel?: string
  batch?: boolean
  batchTimeout?: string
  batchCancel?: boolean
  batchDiscard?: boolean
  batchDiscardPending?: boolean
  batchAdopt?: string
}

export function toLogLevel(opts: GlobalOptions): number {
  if (opts.quiet) return 2
  if (opts.verbose) return 4
  return 3
}

export function toTranslateOptions(opts: TranslateCliOptions): GroupTranslateOptions {
  return {
    mode: opts.mode,
    humanEdits: opts.includeAdopted ? 'replace' : opts.humanEdits,
    dry: opts.dry,
    ci: opts.ci,
    ...(opts.check ? { check: true } : {}),
    force: opts.force,
    prune: opts.prune,
    locales: opts.locales ? opts.locales.split(',').map((l) => l.trim()) : undefined,
    keys: opts.keys,
    maxCost: opts.maxCost === undefined ? undefined : Number(opts.maxCost),
    ...(opts.includeAdopted ? { includeAdopted: true } : {}),
    ...(opts.resetLock ? { resetLock: true } : {}),
    ...(opts.batch === undefined ? {} : { batch: opts.batch }),
    ...(opts.batchTimeout === undefined ? {} : { batchTimeoutMinutes: Number(opts.batchTimeout) }),
    ...(opts.batchCancel ? { batchAction: 'cancel' as const } : opts.batchDiscard ? { batchAction: 'discard' as const } : opts.batchDiscardPending ? { batchAction: 'discard-pending' as const } : {}),
    ...(opts.batchAdopt === undefined ? {} : { batchAdopt: opts.batchAdopt }),
  }
}
