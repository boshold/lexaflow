import type { EchoOptions } from '../../core/echo.js'
import type { InterpolationConfig } from '../../types/config.js'
import { createLogger } from '../../utils/logger.js'
import type { AiBatchItem } from './batcher.js'
import { formCategories } from './prompt.js'
import type { ReviewOutput } from './response.js'
import { attemptText } from './response.js'
import { verifyItem } from './verify.js'
import type { TextChecks } from './verify.js'

const logger = createLogger('ai')

export interface ReviewItem {
  item: AiBatchItem
  translation: string
  /** Why the item was flagged (`review: 'flagged'`) */
  flags?: string[]
}

export interface ReviewBatchContext {
  locale: string
  batchIndex: number
  batchCount: number
  interpolation: InterpolationConfig
  protectVueI18nSyntax?: boolean
  /** Echo check for corrections; a correction that repeats the source is dropped */
  echo?: (item: AiBatchItem) => EchoOptions
  /** Mis-decoded characters and foreign-script letters drop a correction */
  textChecks?: TextChecks
  request(items: ReviewItem[]): Promise<ReviewOutput>
  isStopError(error: unknown): boolean
}

export interface ReviewBatchResult {
  corrections: Map<string, string>
  warnings: string[]
  /** Corrections that failed verification */
  dropped: number
  /** The review request failed; the batch kept its translations */
  failed: boolean
  /** Items the reviewer left unchanged: no correction and no dropped correction; empty when the request failed */
  confirmed: string[]
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function truncate(value: string, length = 200): string {
  return value.length <= length ? value : `${value.slice(0, length - 1)}…`
}

export async function reviewBatch(
  ctx: ReviewBatchContext,
  items: ReviewItem[],
): Promise<ReviewBatchResult> {
  const corrections = new Map<string, string>()
  const warnings: string[] = []
  let dropped = 0
  if (items.length === 0) return { corrections, warnings, dropped, failed: false, confirmed: [] }

  let response: Awaited<ReturnType<ReviewBatchContext['request']>>
  try {
    response = await ctx.request(items)
  } catch (error) {
    if (ctx.isStopError(error)) throw error
    const warning = `${ctx.locale}: review skipped for batch ${ctx.batchIndex}/${ctx.batchCount} (${message(error)})`
    logger.warn(warning)
    warnings.push(warning)
    return { corrections, warnings, dropped, failed: true, confirmed: [] }
  }

  const known = new Map(items.map(item => [item.item.id, item]))
  const droppedIds = new Set<string>()
  for (const correction of response.corrections) {
    const original = known.get(correction.id)
    if (!original || corrections.has(correction.id)) {
      logger.debug(`${ctx.locale}: ignored review correction for unknown or duplicate id ${correction.id}`)
      continue
    }
    const categories = formCategories(original.item)
    const verified = verifyItem({
      source: original.item.value,
      translation: correction.text,
      ...(categories !== undefined && { formCategories: categories, forms: correction.forms ?? [] }),
      maxLength: original.item.maxLength,
      pipePluralForms: original.item.pipePluralForms,
      pipePluralCategories: original.item.pipePluralCategories,
      countMessage: original.item.countMessage,
      acceptOneForm: true,
      protectVueI18nSyntax: ctx.protectVueI18nSyntax,
      interpolation: ctx.interpolation,
      ...(ctx.echo && { echo: ctx.echo(original.item) }),
      ...(ctx.textChecks && { textChecks: ctx.textChecks }),
    })
    if (!verified.ok) {
      const problem = verified.failures.map(failure => failure.reason).join('; ')
      logger.debug(`${ctx.locale}: dropped review correction for ${correction.id} (${truncate(correction.reason)}; ${problem}): ${truncate(attemptText(correction))}`)
      dropped++
      droppedIds.add(correction.id)
      continue
    }
    corrections.set(correction.id, verified.text)
  }

  if (corrections.size > items.length / 2) {
    const warning = `${ctx.locale}: review changed ${corrections.size} of ${items.length} items`
    logger.warn(warning)
    warnings.push(warning)
  }
  const confirmed = items.map(item => item.item.id).filter(id => !corrections.has(id) && !droppedIds.has(id))
  return { corrections, warnings, dropped, failed: false, confirmed }
}
