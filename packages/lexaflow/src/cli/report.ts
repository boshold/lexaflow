import { effectiveTier, isAiProvider, parseGroupId } from '@bosdev/lexaflow-library'
import type { AdapterEstimate, LexaflowConfig, TranslateResult, UsageBilling } from '@bosdev/lexaflow-library'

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

function formatCost(row: ReportRow): string {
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
  return renderTable('Usage', report.perLocale, report.total, context)
}

export function renderEstimate(report: EstimateReport, context: ReportContext): string {
  return renderTable('Estimate', report.perLocale, report.total, context)
}

const MAX_LISTED_ECHOES = 20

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

// Undefined when the engine already warned that the cap is not applied.
export function renderBudgetLine(maxCost: number, estimate: AdapterEstimate): string | undefined {
  const estimatedCost = estimate.paidEquivalentUsd
  if (estimatedCost === null && estimate.billing === 'subscription') return undefined
  const status = estimatedCost !== null && estimatedCost <= maxCost ? 'fits' : 'exceeds budget'
  const cost = estimatedCost === null ? 'n/a' : `$${estimatedCost.toFixed(2)}`
  return `Budget: $${maxCost.toFixed(2)}, estimate ${cost} at list price, ${status}`
}

export function renderStop(result: TranslateResult): string {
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
