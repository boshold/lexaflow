import { describe, expect, it } from 'vitest'
import { totalEstimate, type AdapterEstimate, type AdapterUsage, type TranslateResult } from '@bosdev/lexaflow-library'
import { formatEntryId, renderAcceptedEchoes, renderBatchEstimate, renderBatchRun, renderBatchSizeChanges, renderCollapsedForms, renderDroppedForms, renderRepairedEncoding, renderReviewFlagged, renderBudgetLine, renderEstimate, renderPendingGroups, renderStop, renderUsage, reportContext, stopExitCode } from '../../src/cli/report.js'
import { translationResult } from '../helpers/group-engine.js'

const usage = (overrides: Partial<AdapterUsage> = {}): AdapterUsage => ({
  requests: 9,
  inputTokens: 14_204,
  outputTokens: 5_131,
  costUsd: 0,
  paidEquivalentUsd: 0.0171,
  model: 'gemini-2.5-flash',
  ...overrides,
})

const estimate = (overrides: Partial<AdapterEstimate> = {}): AdapterEstimate => ({
  requests: 9,
  inputTokens: 14_204,
  outputTokens: 5_131,
  costUsd: 0,
  paidEquivalentUsd: 0.13,
  model: 'gemini-2.5-flash',
  ...overrides,
})

describe('CLI reports', () => {
  it('renders usage', () => {
    expect(renderUsage({
      perLocale: {
        de: usage(),
        pl: usage({ requests: 11, inputTokens: 15_890, outputTokens: 6_420, paidEquivalentUsd: 0.0208 }),
      },
      total: usage({ requests: 20, inputTokens: 30_094, outputTokens: 11_551, paidEquivalentUsd: 0.0379 }),
    }, { provider: 'google', tier: 'free' })).toMatchInlineSnapshot(`
      "Usage (google/gemini-2.5-flash, tier: free)
      Locale      Requests  Input tok  Output tok  Cost
      de                 9     14,204       5,131  $0.0000 (list $0.0171)
      pl                11     15,890       6,420  $0.0000 (list $0.0208)
      Total             20     30,094      11,551  $0.0000 (list $0.0379)"
    `)
  })

  it('renders estimate with unknown price', () => {
    const unknown = estimate({
      costUsd: null,
      paidEquivalentUsd: null,
      model: 'google/gemini-2.5-flash',
    })
    expect(renderEstimate({ perLocale: { de: unknown }, total: unknown }, {
      provider: 'google',
      tier: 'paid',
    })).toMatchInlineSnapshot(`
      "Estimate (google/gemini-2.5-flash, tier: paid)
      Cost and list price unknown: token measurements or price data unavailable for google/gemini-2.5-flash
      Locale      Requests  Input tok  Output tok  Cost
      de                 9     14,204       5,131  unknown (list unknown)
      Total              9     14,204       5,131  unknown (list unknown)"
    `)
  })

  it('prints the estimate range per locale and the total range', () => {
    const de = estimate({ paidEquivalentUsd: 0.021, range: { low: 0.017, mid: 0.021, high: 0.028, calibrated: false } })
    const fr = estimate({ paidEquivalentUsd: 0.01, range: { low: 0.009, mid: 0.01, high: 0.011, calibrated: true, calibrationItems: 400 } })
    const total = estimate({ paidEquivalentUsd: 0.031, range: { low: 0.026, mid: 0.031, high: 0.039, calibrated: false } })
    const lines = renderEstimate({ perLocale: { de, fr }, total }, { provider: 'google', tier: 'paid' }).split('\n')
    expect(lines.slice(-3)).toEqual([
      'Range de: $0.021 (0.017–0.028, uncalibrated)',
      'Range fr: $0.010 (0.009–0.011, calibrated from 400 items)',
      'Range total: $0.031 (0.026–0.039, uncalibrated)',
    ])
  })

  it('prints no range without range data', () => {
    expect(renderEstimate({ perLocale: { de: estimate() }, total: estimate() }, { provider: 'google', tier: 'paid' })).not.toContain('Range')
  })

  it('lists usage per pricing model when a run used several models (#78)', () => {
    const observation = (pricingModel: string, inputTokens: number, outputTokens: number, costUsd: number) => ({ pricingModel, inputTokens, outputTokens, costUsd, paidEquivalentUsd: costUsd })
    const total = usage({ model: 'multiple', requests: 3, inputTokens: 3_500, outputTokens: 350, costUsd: 0.03, paidEquivalentUsd: 0.03, attempts: [
      { observations: [observation('claude-haiku-5-5', 1_000, 100, 0.005)] },
      { observations: [observation('claude-haiku-5-5', 1_000, 100, 0.005)] },
      { observations: [observation('claude-sonnet-5', 1_500, 150, 0.02)] },
    ] })
    const lines = renderUsage({ perLocale: { de: total }, total }, { provider: 'anthropic', tier: 'paid' }).split('\n')
    expect(lines.slice(-3)).toEqual([
      'By model:',
      '  claude-haiku-5-5: 2 request(s), 2,000 input tok, 200 output tok, $0.0100 (list $0.0100)',
      '  claude-sonnet-5: 1 request(s), 1,500 input tok, 150 output tok, $0.0200 (list $0.0200)',
    ])
  })

  it('adds no model rows for a single-model run or unknown token counts propagate', () => {
    const one = usage({ attempts: [{ observations: [{ pricingModel: 'gemini-2.5-flash', inputTokens: 10, outputTokens: 1, costUsd: 0, paidEquivalentUsd: 0 }] }] })
    expect(renderUsage({ perLocale: { de: one }, total: one }, { provider: 'google', tier: 'free' })).not.toContain('By model')
    const mixed = usage({ model: 'multiple', attempts: [
      { observations: [{ pricingModel: 'a', inputTokens: null, outputTokens: 1, costUsd: null, paidEquivalentUsd: null }] },
      { observations: [{ pricingModel: 'b', inputTokens: 2, outputTokens: 1, costUsd: 0.001, paidEquivalentUsd: 0.001 }] },
    ] })
    expect(renderUsage({ perLocale: {}, total: mixed }, { provider: 'x', tier: 'paid' })).toContain('  a: 1 request(s), unknown input tok, 1 output tok, unknown (list unknown)')
  })

  it('exits 4 only for retry-later stops; fatal and unknown reasons exit 1', () => {
    for (const reason of ['quota', 'budget', 'batch']) expect(stopExitCode({ reason, message: 'x' })).toBe(4)
    for (const reason of ['fatal', 'something-new']) expect(stopExitCode({ reason, message: 'x' })).toBe(1)
  })

  it('renders a fatal stop as an error that keeps the written translations', () => {
    const stopped = { reason: 'fatal', message: 'Review failed: invalid response schema' }
    expect(renderStop({ translated: 3, failed: 0, pending: 2, stopped }))
      .toBe('Error: Review failed: invalid response schema. 3 translated, 2 pending. Completed translations are written; fix the review model or its credentials, then rerun.')
  })

  it('lists pending groups per locale grouped by reason, at most 10, with the rest counted (#90)', () => {
    const group = (key: string, reason: 'missing' | 'stale' | 'count', namespace = '') => ({ locale: 'de', namespace, key, reason })
    const groups = [group('a', 'stale'), group('b', 'missing', 'admin'), ...Array.from({ length: 10 }, (_, index) => group(`k${index}`, 'missing')), group('c', 'count')]
    expect(renderPendingGroups('de', groups, 5)).toEqual([
      'Pending de (18):',
      '  missing: admin::b, k0, k1, k2, k3, k4, k5, k6, k7',
      '  stale: a',
      '  ...and 8 more; use --json for the list',
    ])
  })

  it('lists nothing without pending groups and counts groups beyond the cap alone', () => {
    expect(renderPendingGroups('de', [], 0)).toEqual([])
    expect(renderPendingGroups('fr', [], 3)).toEqual(['Pending fr (3):', '  ...and 3 more; use --json for the list'])
  })

  it('renders accepted echoes per locale', () => {
    const result = translationResult({ translated: 3, duration: 1, acceptedEchoes: { es: 2, fr: 1 } })
    expect(renderAcceptedEchoes(result)).toBe([
      'Accepted echoes es: 2 (same as the source after a single-item request; check with lexaflow qa)',
      'Accepted echoes fr: 1 (same as the source after a single-item request; check with lexaflow qa)',
    ].join('\n'))
    expect(renderAcceptedEchoes({ ...result, acceptedEchoes: undefined })).toBeUndefined()
  })

  it('renders the collapsed forms of one-form values per locale', () => {
    const result = translationResult({ translated: 3, pending: 0, skipped: 0, failed: 0, errors: [], duration: 1, collapsedForms: { cs: 2, pl: 0 } })
    expect(renderCollapsedForms(result)).toBe('Collapsed forms cs: 2 one-form value(s) answered with equal plural forms, kept as one form without a retry')
    expect(renderCollapsedForms({ ...result, collapsedForms: undefined })).toBeUndefined()
  })

  it('renders the dropped forms of count messages per locale', () => {
    const result = translationResult({ translated: 3, pending: 0, skipped: 0, failed: 0, errors: [], duration: 1, droppedForms: { es: 4 } })
    expect(renderDroppedForms(result)).toBe("Dropped forms es: 4 count message(s) answered with plural categories the locale's rule does not use, kept without them and without a retry")
    expect(renderDroppedForms({ ...result, droppedForms: undefined })).toBeUndefined()
  })

  it('renders the encoding repairs per locale', () => {
    const result = translationResult({ translated: 3, pending: 0, skipped: 0, failed: 0, errors: [], duration: 1, repairedEncoding: { fr: 2, cs: 1 } })
    expect(renderRepairedEncoding(result)).toBe('Repaired encoding fr: 2\nRepaired encoding cs: 1')
    expect(renderRepairedEncoding({ ...result, repairedEncoding: undefined })).toBeUndefined()
  })

  it('renders lowered batch sizes per locale', () => {
    const result = translationResult({
      translated: 1, pending: 0, skipped: 0, failed: 0, errors: [], duration: 1,
      batchSizeChanges: { es: [{ afterBatch: 2, from: 40, to: 20 }, { afterBatch: 4, from: 20, to: 10 }], fr: [{ afterBatch: 3, from: 40, to: 20 }] },
    })
    expect(renderBatchSizeChanges(result)).toBe(
      'Batch size es: 40 -> 20 after batch 2, 20 -> 10 after batch 4\nBatch size fr: 40 -> 20 after batch 3',
    )
    expect(renderBatchSizeChanges({ ...result, batchSizeChanges: undefined })).toBeUndefined()
  })

  it('lists the keys of accepted echoes, at most 20 per locale', () => {
    const ids = Array.from({ length: 22 }, (_, index) => JSON.stringify(['common', [`label${String(index).padStart(2, '0')}`]]))
    ids[0] = '["common",["items_one"]]'
    const result = translationResult({
      translated: 22, pending: 0, skipped: 0, failed: 0, errors: [], duration: 1,
      acceptedEchoes: { es: 22 },
      acceptedEchoIds: { es: ids },
    })
    const lines = renderAcceptedEchoes(result)?.split('\n') ?? []
    expect(lines[0]).toBe('Accepted echoes es: 22 (same as the source after a single-item request; check with lexaflow qa)')
    expect(lines[1]).toMatch(/^ {2}common::items_one, common::label01, .*common::label19, \.\.\. 2 more$/)
    expect(formatEntryId('["",["title"]]')).toBe('title')
    expect(formatEntryId('["common",["list",0,"title"]]')).toBe('common::list[0].title')
    expect(formatEntryId('opaque::provider:id')).toBe('opaque::provider:id')
  })

  it('renders the flagged review share per locale', () => {
    const result = translationResult({
      translated: 1, pending: 0, skipped: 0, failed: 0, errors: [], duration: 1,
      reviewFlagged: { es: { flagged: 12, total: 340 } },
    })
    expect(renderReviewFlagged(result)).toBe('Review flagged es: 12 of 340 item(s)')
    expect(renderReviewFlagged({ ...result, reviewFlagged: undefined })).toBeUndefined()
  })

  it('renders budget status', () => {
    expect(renderBudgetLine(2, estimate())).toMatchInlineSnapshot(
      '"Budget: $2.00, estimate $0.13 at list price, fits"',
    )
    expect(renderBudgetLine(0.1, estimate())).toMatchInlineSnapshot(
      '"Budget: $0.10, estimate $0.13 at list price, exceeds budget"',
    )
  })

  it('renders a subscription run with tier, zero cost and list price', () => {
    const row = estimate({ costUsd: 0, paidEquivalentUsd: 0.0004, model: 'claude-haiku-5-5', billing: 'subscription' })
    expect(renderEstimate({ perLocale: { de: row }, total: row }, { provider: 'claude-code', tier: 'subscription' }))
      .toMatchInlineSnapshot(`
        "Estimate (claude-code/claude-haiku-5-5, tier: subscription)
        Locale      Requests  Input tok  Output tok  Cost
        de                 9     14,204       5,131  $0.0000 (list $0.0004)
        Total              9     14,204       5,131  $0.0000 (list $0.0004)"
      `)
  })

  it('retains known subscription zero when the list price is unknown', () => {
    const row = usage({ costUsd: 0, paidEquivalentUsd: null, model: 'claude-future', billing: 'subscription' })
    expect(renderUsage({ perLocale: { de: row }, total: row }, { provider: 'claude-code', tier: 'subscription' }))
      .toMatchInlineSnapshot(`
        "Usage (claude-code/claude-future, tier: subscription)
        List price unknown: token measurements or price data unavailable for claude-code/claude-future
        Locale      Requests  Input tok  Output tok  Cost
        de                 9     14,204       5,131  $0.0000 (list unknown)
        Total              9     14,204       5,131  $0.0000 (list unknown)"
      `)
  })

  it('renders missing token measurements independently from measured zero and explicit cost', () => {
    const unknown = usage({ inputTokens: null, outputTokens: 0, cacheReadTokens: null, costUsd: 0.03, paidEquivalentUsd: 0.03 })
    const measured = usage({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, paidEquivalentUsd: 0 })
    const text = renderUsage({ perLocale: { de: unknown, fr: measured }, total: unknown }, { provider: 'google', tier: 'paid' })
    expect(text).toContain('Output tok  Cache read  Cost')
    expect(text).toMatch(/de\s+9\s+unknown\s+0\s+unknown\s+\$0\.0300 \(list \$0\.0300\)/)
    expect(text).toMatch(/fr\s+9\s+0\s+0\s+0\s+\$0\.0000 \(list \$0\.0000\)/)
    expect(text).not.toContain('Cost unknown:')
  })

  it('does not treat an absent cache observation as measured zero in a mixed report', () => {
    const unknown = usage({ inputTokens: 0, outputTokens: null, cacheReadTokens: null, costUsd: null, paidEquivalentUsd: 0.02 })
    const text = renderUsage({ perLocale: { de: unknown, fr: usage() }, total: unknown }, { provider: 'google', tier: 'paid' })
    expect(text).toMatch(/de\s+9\s+0\s+unknown\s+unknown\s+unknown \(list \$0\.0200\)/)
    expect(text).toMatch(/fr\s+9\s+14,204\s+5,131\s+unknown\s+\$0\.0000 \(list \$0\.0171\)/)
    expect(text).toContain('Cost unknown: token measurements or price data unavailable')
  })

  it('renders nullable custom estimates without substituting zero', () => {
    const row = estimate({ inputTokens: null, outputTokens: null, costUsd: null, paidEquivalentUsd: null })
    const text = renderEstimate({ perLocale: { de: row }, total: row }, { provider: 'google', tier: 'paid' })
    expect(text).toMatch(/de\s+9\s+unknown\s+unknown\s+unknown \(list unknown\)/)
    expect(text).not.toContain('Cache read')
  })

  it('labels mixed model totals without inventing one provider model', () => {
    const row = usage({ model: 'multiple', inputTokens: null, outputTokens: null, costUsd: null, paidEquivalentUsd: null })
    expect(renderUsage({ perLocale: { de: row }, total: row }, { provider: 'google', tier: 'paid' }))
      .toMatch(/^Usage \(multiple models, tier: paid\)/)
  })

  it('leaves the unapplied-cap notice of an unpriced subscription run to the engine', () => {
    const unknown = estimate({ costUsd: 0, paidEquivalentUsd: null, model: 'claude-future', billing: 'subscription' })
    expect(renderBudgetLine(1, unknown)).toBeUndefined()
    expect(renderBudgetLine(1, { ...unknown, billing: 'paid' })).toBe('Budget: $1.00, estimate n/a at list price, exceeds budget')
    expect(renderBudgetLine(1, { ...unknown, paidEquivalentUsd: 0.5 })).toBe('Budget: $1.00, estimate $0.50 at list price, fits')
  })

  it('renders quota, runtime budget, pre-run, and unknown-price stops', () => {
    const result = (stopped: NonNullable<TranslateResult['stopped']>): TranslateResult => translationResult({
      translated: 312,
      pending: 188,
      skipped: 0,
      failed: 2,
      errors: [],
      duration: 1,
      stopped,
    })
    expect(renderStop(result({
      reason: 'quota',
      message: 'Gemini daily quota exhausted (resets ~00:00 PT)',
      pending: 188,
    }))).toMatchInlineSnapshot(
      '"Stopped: Gemini daily quota exhausted (resets ~00:00 PT). 312 translated, 2 failed, 188 pending. Run again later to continue."',
    )
    expect(renderStop(result({
      reason: 'quota',
      message: 'mistral rate limit persisted after 3 retries; if your monthly token cap is reached, access resumes next month',
      pending: 188,
    }))).toMatchInlineSnapshot(
      '"Stopped: mistral rate limit persisted after 3 retries. 312 translated, 2 failed, 188 pending. If your monthly token cap is reached, access resumes next month."',
    )
    expect(renderStop(result({
      reason: 'budget',
      message: 'budget $2.00 reached at list price ($2.01; billed $0.00 on free tier)',
      pending: 188,
    }))).toMatchInlineSnapshot(
      '"Stopped: budget $2.00 reached at list price ($2.01; billed $0.00 on free tier). 312 translated, 2 failed, 188 pending. Raise translation.maxCost or rerun later."',
    )
    expect(renderStop(result({
      reason: 'budget',
      message: 'Estimate $3.40 exceeds budget $2.00; nothing sent',
      pending: 188,
    }))).toMatchInlineSnapshot(
      '"Estimate $3.40 exceeds budget $2.00; nothing sent. Raise --max-cost or narrow with --locales/--keys."',
    )
    expect(renderStop(result({
      reason: 'budget',
      message: 'Cannot enforce maxCost: no price data for google/gemini-2.5-flash',
      pending: 188,
    }))).toMatchInlineSnapshot(
      '"Cannot enforce maxCost: no price data for google/gemini-2.5-flash. Remove maxCost or choose a listed model."',
    )
  })
})

describe('Message Batches reports', () => {
  it('splits the estimate into the batch share and the synchronous follow-ups', () => {
    expect(renderBatchEstimate(estimate({ requests: 12, paidEquivalentUsd: 1.5, batch: { requests: 10, paidEquivalentUsd: 1.2 } })))
      .toBe('Batch: 10 request(s) at batch prices $1.20, synchronous follow-ups 2 request(s) $0.30 (no cache marker in the batch)')
    expect(renderBatchEstimate(estimate())).toBeUndefined()
  })

  it('shows the follow-ups of all locales of a dry run, none counted negative', () => {
    const locale = estimate({ requests: 110, paidEquivalentUsd: 1.2, cacheReadTokens: 30, batch: { requests: 100, paidEquivalentUsd: 1 } })
    expect(renderBatchEstimate(totalEstimate([locale, locale, locale])!))
      .toBe('Batch: 300 request(s) at batch prices $3.00, synchronous follow-ups 30 request(s) $0.60 (no cache marker in the batch)')
  })

  it('reports the batch of a run and what went synchronously', () => {
    expect(renderBatchRun(translationResult({ batch: { submitted: 10, resumed: 0, replayable: 7, costUsd: 0.42,
      counts: { succeeded: 8, errored: 1, canceled: 0, expired: 1, dropped: 1, unused: 0 } } })))
      .toBe('Batch: 10 request(s) submitted, 7 answered from results, 2 errored, expired or canceled (sent synchronously), 1 result(s) dropped (unknown id or changed request), batch cost $0.42 for all billed results (in the total)')
    expect(renderBatchRun(translationResult({ batch: { submitted: 0, resumed: 0, replayable: 0, costUsd: 0,
      counts: { succeeded: 0, errored: 0, canceled: 0, expired: 0, dropped: 0, unused: 0 }, message: 'Batch record discarded' } }))).toBe('Batch: Batch record discarded')
    expect(renderBatchRun(translationResult({ batch: { submitted: 0, resumed: 4, replayable: 2, costUsd: 0, earlierCostUsd: 0.21,
      counts: { succeeded: 4, errored: 0, canceled: 0, expired: 0, dropped: 0, unused: 2 } } })))
      .toBe('Batch: 4 request(s) resumed, 2 answered from results, 2 result(s) no longer needed, batch cost $0.00 for all billed results (in the total), $0.21 counted by an earlier run')
    expect(renderStop(translationResult({ stopped: { reason: 'batch', message: 'Batch msgbatch_1 still running after 60 min', pending: 3 }, pending: 3 })))
      .toBe('Stopped: Batch msgbatch_1 still running after 60 min. 0 translated, 3 pending.')
  })
})


describe('usage reports with incomplete provider metadata', () => {
  it('distinguishes unknown prices from free work in ranges and batch estimates', () => {
    const total = estimate({ range: { low: null, high: null, mid: null, calibrated: true } })
    expect(renderEstimate({ perLocale: {}, total }, { provider: 'other', tier: 'paid' }))
      .toContain('Range total: unknown (unknown–unknown, calibrated from 0 items)')
    for (const [price, batchPrice] of [[null, 1], [1, null]] as const) {
      const rendered = renderBatchEstimate(estimate({ requests: 3, paidEquivalentUsd: price, batch: { requests: 2, paidEquivalentUsd: batchPrice } }))
      expect(rendered).toContain('synchronous follow-ups 1 request(s) n/a')
    }
    const counts = { succeeded: 0, errored: 0, canceled: 0, expired: 0, dropped: 0, unused: 0 }
    expect(renderBatchRun(translationResult({ batch: { counts, costUsd: null, submitted: 0, resumed: 0, replayable: 0 } }))).toBeUndefined()
    expect(renderBatchRun(translationResult({ batch: { counts, costUsd: null, submitted: 1, resumed: 0, replayable: 0 } }))).toContain('batch cost n/a')
  })

  it('infers bare and namespaced models and respects the observed billing tier', () => {
    expect(reportContext(undefined, 'mistral-large', 'subscription')).toEqual({ provider: 'mistral', tier: 'subscription' })
    expect(reportContext(undefined, 'custom/model', undefined)).toEqual({ provider: 'custom', tier: 'free' })
    expect(reportContext(undefined, 'claude-haiku-5-5', undefined)).toEqual({ provider: 'anthropic', tier: 'paid' })
    expect(reportContext(undefined, 'claude-haiku-5-5', 'subscription').provider).toBe('claude-code')
    expect(reportContext(undefined, 'o3', 'paid').provider).toBe('openai')
    expect(reportContext(undefined, 'gpt-6-luna', 'subscription').provider).toBe('codex')
    expect(renderStop(translationResult())).toBe('')
  })
})
