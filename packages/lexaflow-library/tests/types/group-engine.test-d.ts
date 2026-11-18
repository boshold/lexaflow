import { expectTypeOf } from 'vitest'
import { composeGroupEngine } from '../../src/api/group-engine.js'
import type { AdapterUsage, AdapterEstimate, GroupConfig, GroupEngine, GroupEngineServices, GroupGatePolicy, GroupImportCatalog, GroupTranslateOptions, WatchSession, ReviewLocaleResult, TranslateBatchRequest, ValidationIssue } from '../../src/index.js'

declare const services: GroupEngineServices
declare const config: GroupConfig
expectTypeOf(composeGroupEngine(services)).toEqualTypeOf<GroupEngine>()
expectTypeOf(config.translation.mode).toEqualTypeOf<'incremental' | 'missing'>()
expectTypeOf(config.translation.humanEdits).toEqualTypeOf<'preserve' | 'replace'>()
expectTypeOf(config.ai?.termNotes.job?.note).toEqualTypeOf<string | undefined>()
expectTypeOf<TranslateBatchRequest['skipReview']>().toEqualTypeOf<boolean | undefined>()
expectTypeOf<ReviewLocaleResult['skipped']['handWritten']>().toEqualTypeOf<number | undefined>()
const options = { mode: 'missing', humanEdits: 'replace', signal: new AbortController().signal, deadlineAt: 123 } satisfies GroupTranslateOptions
void options
const policy = { producer: 'raw', qa: { script: { allow: ['漢'] }, pluralForms: { minLengthRatio: 0.4 }, severity: { script: 'off', 'plural-forms': 'warning' } } } satisfies GroupGatePolicy
void policy
declare const importCatalog: GroupImportCatalog
void importCatalog({ format: 'nuxt-i18n', input: 'old.json', output: 'source.json', cwd: '/project' })
const { qa: _qa, ...incomplete } = services
// @ts-expect-error Every service must be supplied before composing a facade.
composeGroupEngine(incomplete)
// @ts-expect-error Import is a separate config-free service.
services.import({ format: 'vue-i18n', input: 'old.json', output: 'source.json' })
// @ts-expect-error Resolved notes cannot retain shorthand strings.
const invalidNote: NonNullable<GroupConfig['ai']>['termNotes'] = { job: 'visit' }
void invalidNote

expectTypeOf<AdapterUsage['inputTokens']>().toEqualTypeOf<number | null>()
expectTypeOf<AdapterUsage['outputTokens']>().toEqualTypeOf<number | null>()
expectTypeOf<AdapterUsage['cacheReadTokens']>().toEqualTypeOf<number | null | undefined>()
expectTypeOf<AdapterEstimate['inputTokens']>().toEqualTypeOf<number | null>()
expectTypeOf<AdapterEstimate['outputTokens']>().toEqualTypeOf<number | null>()
const unknownUsage = { requests: 1, inputTokens: null, outputTokens: null, cacheReadTokens: null,
  costUsd: 0, paidEquivalentUsd: null, model: 'codex/default', billing: 'subscription',
  attempts: [{ observations: [{ inputTokens: null, outputTokens: null, cacheWrite5mTokens: null, cacheWrite1hTokens: 0, pricingModel: 'codex/default', costUsd: 0, paidEquivalentUsd: null }] }],
} satisfies AdapterUsage
void unknownUsage

expectTypeOf(services.watch()).toEqualTypeOf<Promise<WatchSession>>()
expectTypeOf(services.stopWatch()).toEqualTypeOf<Promise<void>>()
declare const session: WatchSession
expectTypeOf(session.closed).toEqualTypeOf<Promise<void>>()
expectTypeOf(session.stop()).toEqualTypeOf<Promise<void>>()
// @ts-expect-error Watch readiness remains on engine.watch.
services.startWatch()

expectTypeOf<ValidationIssue['locale']>().toEqualTypeOf<string | undefined>()
expectTypeOf<ValidationIssue['form']>().toEqualTypeOf<number | undefined>()
expectTypeOf<ValidationIssue['file']>().toEqualTypeOf<string | undefined>()
