import { PendingReasonSchema, effectiveTier, isAiProvider, parseGroupId } from '@bosdev/lexaflow-library'
import { EXIT_CODES } from './exit-codes.js'
import type { AdapterEstimate, EstimateRange, LexaflowConfig, PendingGroup, TranslateResult, UsageBilling } from '@bosdev/lexaflow-library'

type UsageReport = NonNullable<TranslateResult['usage']>
type EstimateReport = NonNullable<TranslateResult['estimate']>

export interface ReportContext {
  provider: string
  tier: string
}

interface ReportRow {
  requests: number
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens?: number | null
  costUsd: number | null
  paidEquivalentUsd: number | null
  model: string
  billing?: UsageBilling
}

function formatNumber(value: number | null | undefined): string {
  return value == null ? 'unknown' : value.toLocaleString('en-US')
}

function formatCost(row: Pick<ReportRow, 'costUsd' | 'paidEquivalentUsd'>): string {
  const cost = row.costUsd === null ? 'unknown' : `$${row.costUsd.toFixed(4)}`
  const equivalent = row.paidEquivalentUsd === null ? 'unknown' : `$${row.paidEquivalentUsd.toFixed(4)}`
  return `${cost} (list ${equivalent})`
}

function renderTable(
  label: 'Usage' | 'Estimate',
  perLocale: Record<string, ReportRow>,
  total: ReportRow,
  context: ReportContext,
): string {
  const model = total.model === 'multiple' ? 'multiple models'
    : total.model.includes('/') ? total.model : `${context.provider}/${total.model}`
  const lines = [`${label} (${model}, tier: ${context.tier})`]
  if (total.costUsd === null || total.paidEquivalentUsd === null) {
    const missing = total.costUsd === null
      ? total.paidEquivalentUsd === null ? 'Cost and list price' : 'Cost'
      : 'List price'
    lines.push(`${missing} unknown: token measurements or price data unavailable for ${model}`)
  }
  const showCache = [total, ...Object.values(perLocale)].some(row => row.cacheReadTokens !== undefined)
  lines.push(`Locale      Requests  Input tok  Output tok  ${showCache ? 'Cache read  ' : ''}Cost`)
  for (const [locale, row] of Object.entries(perLocale)) {
    lines.push(renderRow(locale, row, showCache))
  }
  lines.push(renderRow('Total', total, showCache))
  return lines.join('\n')
}

function renderRow(label: string, row: ReportRow, showCache: boolean): string {
  return [
    label.padEnd(10),
    String(row.requests).padStart(8),
    formatNumber(row.inputTokens).padStart(9),
    formatNumber(row.outputTokens).padStart(10),
    ...(showCache ? [formatNumber(row.cacheReadTokens).padStart(10)] : []),
    formatCost(row),
  ].join('  ')
}

export function renderUsage(report: UsageReport, context: ReportContext): string {
  return [renderTable('Usage', report.perLocale, report.total, context), ...renderModelUsage(report.total)].join('\n')
}

type Observation = NonNullable<UsageReport['total']['attempts']>[number]['observations'][number]

interface ModelUsage {
  requests: number
  inputTokens: number | null
  outputTokens: number | null
  costUsd: number | null
  paidEquivalentUsd: number | null
}

function addObservation(sum: ModelUsage, row: Observation): ModelUsage {
  return {
    requests: sum.requests,
    inputTokens: sumNullable([sum.inputTokens, row.inputTokens]),
    outputTokens: sumNullable([sum.outputTokens, row.outputTokens]),
    costUsd: sumNullable([sum.costUsd, row.costUsd]),
    paidEquivalentUsd: sumNullable([sum.paidEquivalentUsd, row.paidEquivalentUsd]),
  }
}

/** Rows per pricing model when translation and review used different models; empty for a single-model run */
function renderModelUsage(total: UsageReport['total']): string[] {
  const models = new Map<string, ModelUsage>()
  for (const attempt of total.attempts ?? []) {
    const seen = new Set<string>()
    for (const row of attempt.observations) {
      const current = models.get(row.pricingModel) ?? { requests: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, paidEquivalentUsd: 0 }
      const next = addObservation(current, row)
      if (!seen.has(row.pricingModel)) next.requests++
      seen.add(row.pricingModel)
      models.set(row.pricingModel, next)
    }
  }
  if (models.size < 2) return []
  return ['By model:', ...[...models].map(([model, row]) =>
    `  ${model}: ${row.requests} request(s), ${formatNumber(row.inputTokens)} input tok, ${formatNumber(row.outputTokens)} output tok, ${formatCost(row)}`)]
}

export function renderEstimate(report: EstimateReport, context: ReportContext): string {
  return [renderTable('Estimate', report.perLocale, report.total, context), ...renderRanges(report)].join('\n')
}

function sumNullable(values: ReadonlyArray<number | null>): number | null {
  let sum = 0
  for (const value of values) {
    if (value === null) return null
    sum += value
  }
  return sum
}

function formatRange(label: string, range: EstimateRange): string {
  const amount = (value: number | null) => value === null ? 'unknown' : value.toFixed(3)
  const mid = range.mid === null ? 'unknown' : `$${amount(range.mid)}`
  const basis = range.calibrated ? `calibrated from ${range.calibrationItems ?? 0} items` : 'uncalibrated'
  return `Range ${label}: ${mid} (${amount(range.low)}–${amount(range.high)}, ${basis})`
}

function renderRanges(report: EstimateReport): string[] {
  const perLocale = Object.entries(report.perLocale).flatMap(([locale, row]) => row.range === undefined ? [] : [{ locale, range: row.range }])
  const total = report.total.range
  return [...perLocale.map(entry => formatRange(entry.locale, entry.range)), ...(total === undefined ? [] : [formatRange('total', total)])]
}

const MAX_LISTED_ECHOES = 20
const MAX_LISTED_PENDING = 10

/** Pending groups of one locale by reason: the first ten, the rest (and those beyond the engine's cap) counted */
export function renderPendingGroups(locale: string, groups: readonly PendingGroup[], omitted = 0): string[] {
  const total = groups.length + omitted
  if (total === 0) return []
  const listed = groups.slice(0, MAX_LISTED_PENDING)
  const lines = PendingReasonSchema.options.flatMap(reason => {
    const keys = listed.filter(group => group.reason === reason).map(group => group.namespace ? `${group.namespace}::${group.key}` : group.key)
    return keys.length > 0 ? [`  ${reason}: ${keys.join(', ')}`] : []
  })
  const rest = total - listed.length
  return [`Pending ${locale} (${total}):`, ...lines, ...(rest > 0 ? [`  ...and ${rest} more; use --json for the list`] : [])]
}

/** `translate --check`/`--dry`: pending groups of every locale in the result */
export function renderTranslatePending(result: Pick<TranslateResult, 'pendingGroups' | 'pendingGroupsOmitted'>): string[] {
  const groups = result.pendingGroups ?? []
  const omitted = result.pendingGroupsOmitted ?? {}
  const locales = [...new Set([...groups.map(group => group.locale), ...Object.keys(omitted)])]
  return locales.flatMap(locale => renderPendingGroups(locale, groups.filter(group => group.locale === locale), omitted[locale]))
}

/** Display a portable runtime GroupId; retain opaque custom IDs unchanged. */
export function formatEntryId(id: string): string {
  try {
    const [namespace, segments] = parseGroupId(id)
    const key = segments.reduce<string>((path, segment) => typeof segment === 'number'
      ? `${path}[${segment}]` : `${path}${path ? '.' : ''}${segment}`, '')
    return `${namespace ? `${namespace}::` : ''}${key}`
  } catch { return id }
}

/** One line per locale with values written although they echo the source, then their keys; undefined when there are none. */
export function renderAcceptedEchoes(result: TranslateResult): string | undefined {
  const lines = Object.entries(result.acceptedEchoes ?? {})
    .filter(([, count]) => count > 0)
    .flatMap(([locale, count]) => {
      const ids = result.acceptedEchoIds?.[locale] ?? []
      const listed = ids.slice(0, MAX_LISTED_ECHOES).map(formatEntryId).join(', ')
      const more = ids.length > MAX_LISTED_ECHOES ? `, ... ${ids.length - MAX_LISTED_ECHOES} more` : ''
      return [
        `Accepted echoes ${locale}: ${count} (same as the source after a single-item request; check with lexaflow qa)`,
        ...(ids.length > 0 ? [`  ${listed}${more}`] : []),
      ]
    })
  return lines.length > 0 ? lines.join('\n') : undefined
}

/** One line per locale with the items `review: 'flagged'` sent to the review model; undefined without a flagged review. */
export function renderReviewFlagged(result: TranslateResult): string | undefined {
  const lines = Object.entries(result.reviewFlagged ?? {})
    .map(([locale, { flagged, total }]) => `Review flagged ${locale}: ${flagged} of ${total} item(s)`)
  return lines.length > 0 ? lines.join('\n') : undefined
}

/** One line per locale whose batch size the adapter lowered; undefined when none was. */
export function renderBatchSizeChanges(result: TranslateResult): string | undefined {
  const lines = Object.entries(result.batchSizeChanges ?? {})
    .filter(([, changes]) => changes.length > 0)
    .map(([locale, changes]) => `Batch size ${locale}: ${changes.map(change => `${change.from} -> ${change.to} after batch ${change.afterBatch}`).join(', ')}`)
  return lines.length > 0 ? lines.join('\n') : undefined
}

/** One line per locale with one-form values whose equal pipe forms were collapsed; undefined when there are none. */
export function renderCollapsedForms(result: TranslateResult): string | undefined {
  const lines = Object.entries(result.collapsedForms ?? {})
    .filter(([, count]) => count > 0)
    .map(([locale, count]) => `Collapsed forms ${locale}: ${count} one-form value(s) answered with equal plural forms, kept as one form without a retry`)
  return lines.length > 0 ? lines.join('\n') : undefined
}

/** One line per locale with count messages whose forms of unlisted categories were dropped; undefined when there are none. */
export function renderDroppedForms(result: TranslateResult): string | undefined {
  const lines = Object.entries(result.droppedForms ?? {})
    .filter(([, count]) => count > 0)
    .map(([locale, count]) => `Dropped forms ${locale}: ${count} count message(s) answered with plural categories the locale's rule does not use, kept without them and without a retry`)
  return lines.length > 0 ? lines.join('\n') : undefined
}

/** One line per locale with answers accepted after an encoding repair; undefined when there are none. */
export function renderRepairedEncoding(result: TranslateResult): string | undefined {
  const lines = Object.entries(result.repairedEncoding ?? {})
    .filter(([, count]) => count > 0)
    .map(([locale, count]) => `Repaired encoding ${locale}: ${count}`)
  return lines.length > 0 ? lines.join('\n') : undefined
}

/** With `--batch`: the batch share of the estimate and the synchronous follow-ups */
export function renderBatchEstimate(estimate: AdapterEstimate): string | undefined {
  if (estimate.batch === undefined) return undefined
  const cost = (value: number | null) => value === null ? 'n/a' : `$${value.toFixed(2)}`
  const followUps = estimate.paidEquivalentUsd === null || estimate.batch.paidEquivalentUsd === null ? null : estimate.paidEquivalentUsd - estimate.batch.paidEquivalentUsd
  return `Batch: ${estimate.batch.requests} request(s) at batch prices ${cost(estimate.batch.paidEquivalentUsd)}, `
    + `synchronous follow-ups ${estimate.requests - estimate.batch.requests} request(s) ${cost(followUps)} (no cache marker in the batch)`
}

/** The Message Batch of the run: requests, results that answered requests, and those sent synchronously */
export function renderBatchRun(result: TranslateResult): string | undefined {
  const batch = result.batch
  if (batch === undefined) return undefined
  if (batch.submitted === 0 && batch.resumed === 0) return batch.message === undefined ? undefined : `Batch: ${batch.message}`
  const { counts } = batch
  const synchronous = counts.errored + counts.expired + counts.canceled
  const parts = [
    batch.submitted > 0 ? `${batch.submitted} request(s) submitted` : `${batch.resumed} request(s) resumed`,
    `${batch.replayable} answered from results`,
    ...(synchronous > 0 ? [`${synchronous} errored, expired or canceled (sent synchronously)`] : []),
    ...(counts.dropped > 0 ? [`${counts.dropped} result(s) dropped (unknown id or changed request)`] : []),
    ...(counts.unused > 0 ? [`${counts.unused} result(s) no longer needed`] : []),
    `batch cost ${batch.costUsd === null ? 'n/a' : `$${batch.costUsd.toFixed(2)}`} for all billed results (in the total)`,
    ...(batch.earlierCostUsd !== undefined ? [`$${batch.earlierCostUsd.toFixed(2)} counted by an earlier run`] : []),
  ]
  return `Batch: ${parts.join(', ')}`
}

// Undefined when the engine already warned that the cap is not applied.
export function renderBudgetLine(maxCost: number, estimate: AdapterEstimate): string | undefined {
  const estimatedCost = estimate.paidEquivalentUsd
  if (estimatedCost === null && estimate.billing === 'subscription') return undefined
  const status = estimatedCost !== null && estimatedCost <= maxCost ? 'fits' : 'exceeds budget'
  const cost = estimatedCost === null ? 'n/a' : `$${estimatedCost.toFixed(2)}`
  return `Budget: $${maxCost.toFixed(2)}, estimate ${cost} at list price, ${status}`
}

interface StopInfo {
  reason: string
  message: string
}

/** Stops that a later run continues */
const RETRY_LATER_REASONS = new Set(['quota', 'budget', 'batch'])

/** 4 for quota, budget and batch stops; 1 for fatal and unknown reasons */
export function stopExitCode(stopped: StopInfo): number {
  return RETRY_LATER_REASONS.has(stopped.reason) ? EXIT_CODES.STOPPED : EXIT_CODES.FAILED
}

export function renderStop(result: Pick<TranslateResult, 'translated' | 'failed' | 'pending'> & { stopped?: StopInfo }): string {
  const stopped = result.stopped
  if (!stopped) return ''

  if (stopped.message.startsWith('Estimate ')) {
    return `${stopped.message}. Raise --max-cost or narrow with --locales/--keys.`
  }
  if (stopped.message.startsWith('Cannot enforce maxCost:')) {
    return `${stopped.message}. Remove maxCost or choose a listed model.`
  }

  const counts = [
    `${result.translated} translated`,
    ...(result.failed > 0 ? [`${result.failed} failed`] : []),
    `${result.pending} pending`,
  ].join(', ')
  if (!RETRY_LATER_REASONS.has(stopped.reason)) {
    const fix = stopped.reason === 'fatal' ? '; fix the review model or its credentials, then rerun' : ''
    return `Error: ${stopped.message}. ${counts}. Completed translations are written${fix}.`
  }
  if (stopped.reason === 'batch') return `Stopped: ${stopped.message}. ${counts}.`
  if (stopped.reason === 'budget') {
    return `Stopped: ${stopped.message}. ${counts}. Raise translation.maxCost or rerun later.`
  }
  const monthlyCapHint = '; if your monthly token cap is reached, access resumes next month'
  const message = stopped.message.toLowerCase().endsWith(monthlyCapHint)
    ? stopped.message.slice(0, -monthlyCapHint.length)
    : stopped.message
  const action = message.toLowerCase().startsWith('mistral rate limit')
    ? 'If your monthly token cap is reached, access resumes next month.'
    : 'Run again later to continue.'
  return `Stopped: ${message}. ${counts}. ${action}`
}

export function reportContext(
  config: LexaflowConfig | undefined,
  model: string,
  billing: UsageBilling | undefined,
): { provider: string; tier: string } {
  const ai = config === undefined ? undefined : readRecord(config, 'ai')
  const provider = readString(ai, 'provider') ?? inferProvider(model)
  if (billing !== undefined) return { provider, tier: billing }
  const tier = readString(ai, 'tier')
  if (tier !== undefined) return { provider, tier }
  return { provider, tier: isAiProvider(provider) ? effectiveTier({ provider }) : 'free' }
}

function readRecord(value: object, key: string): Record<string, unknown> | undefined {
  const property = Reflect.get(value, key)
  return typeof property === 'object' && property !== null ? property : undefined
}

function readString(value: Record<string, unknown> | undefined, key: string): string | undefined {
  const property = value?.[key]
  return typeof property === 'string' ? property : undefined
}

function inferProvider(model: string): string {
  const separator = model.indexOf('/')
  if (separator > 0) return model.slice(0, separator)
  if (model.startsWith('mistral')) return 'mistral'
  return 'google'
}
