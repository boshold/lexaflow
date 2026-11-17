import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { z } from 'zod'
import { renderGroupedMessage, renderSourceGroupedMessage } from '../emitters/grouped.js'
import { escapeVueI18nLiteral } from '../emitters/utils.js'
import { canonicalWriteResource, withWriteResources, type WriteLease } from '../lock/coordinator.js'
import { recoverPendingTransaction } from '../lock/recovery.js'
import { commitGroupTransaction, isReservedTransactionResource, transactionJournalPath, TransactionError, type GroupTransactionPlan, type TransactionOutput, type TransactionSnapshot } from '../lock/transaction.js'
import { emptyGroupLock } from '../lock/v8-codec.js'
import type { TargetState } from '../lock/v8-schema.js'
import type { AdapterEstimate, TranslationAdapter, TranslateBatchRequest } from '../types/adapter.js'
import { GroupConfigSchema, type GroupConfig, type GroupEngineServices, type GroupTranslateOptions, type GroupTranslateResult } from '../types/group-engine.js'
import type { RuntimeGroup } from '../types/runtime-group.js'
import type { MessageWorkPlan, OrphanGroup } from '../types/work-planner.js'
import { parseGroupId } from '../utils/identity.js'
import { OUTPUT_PATH_PRESETS, renderPathPattern } from '../utils/path-pattern.js'
import { readInspectionSnapshot } from './inspection-snapshot.js'
import { validateCandidateGroup } from './message-gate.js'
import { buildRuntimeGroups, buildSourceRuntimeGroups } from './runtime-groups.js'
import { planSourceArtifacts } from './source-artifacts.js'
import { collapseEqualPipeForms, detokenize, tokenize } from './tokenizer.js'
import { planMessageWork } from './work-planner.js'
import { sumEstimate, sumUsage } from './usage.js'

export interface GroupedPipelineContext {
  config: unknown
  sources: readonly { file: string; namespace: string }[]
  cwd?: string
  configFiles?: readonly string[]
  createAdapter?: (config: GroupConfig) => TranslationAdapter | Promise<TranslationAdapter>
  adapter?: TranslationAdapter
  estimateOffline?: (request: TranslateBatchRequest, config: GroupConfig) => Promise<AdapterEstimate>
  transactionBarrier?: GroupTransactionPlan['barrier']
}

const hash = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')
const pair = (group: { id: string; locale: string }) => JSON.stringify([group.id, group.locale])
const ResponseSchema = z.object({
  translations: z.array(z.object({ id: z.string(), translatedValue: z.string() })),
  errors: z.array(z.object({ id: z.string(), error: z.string() })).optional(),
  acceptedEchoes: z.number().int().nonnegative().optional(),
  acceptedEchoIds: z.array(z.string()).optional(),
  reviewFlagged: z.object({ flagged: z.number().int().nonnegative(), total: z.number().int().nonnegative() }).optional(),
  batchSizeChanges: z.array(z.object({ afterBatch: z.number().int().nonnegative(), from: z.number().positive(), to: z.number().positive() })).optional(),
})
const snapshotOf = (file: string, bytes: Uint8Array | null): TransactionSnapshot => ({ file, hash: bytes === null ? null : hash(bytes) })
async function bytesAt(file: string): Promise<Uint8Array | null> {
  try { return await readFile(file) }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null
    throw error
  }
}
function outputPath(config: GroupConfig, locale: string, namespace: string): string {
  return resolve(renderPathPattern(config.output.path ?? OUTPUT_PATH_PRESETS[config.output.namespaceMode], { outputDir: config.outputDir, locale, namespace }))
}
function requestFor(groups: readonly RuntimeGroup[], config: GroupConfig, skipReview: boolean): TranslateBatchRequest {
  const texts = new Map<string, TranslateBatchRequest['texts'][number]>()
  for (const group of groups) for (const member of group.members) {
    const entry = member.entry
    const value = tokenize(entry.value, config.interpolation, { protectVueI18nSyntax: group.render.format !== 'i18next' }).tokenized
    texts.set(member.id, {
      id: member.id, key: entry.key, value,
      ...(entry.context === undefined ? {} : { context: entry.context }),
      ...(entry.example === undefined ? {} : { example: entry.example }),
      ...(entry.note === undefined ? {} : { note: entry.note }),
      ...(entry.maxLength === undefined ? {} : { maxLength: entry.maxLength }),
      ...(entry.pluralForm === undefined ? {} : { pluralForm: entry.pluralForm }),
      ...(entry.contextVariant === undefined ? {} : { contextVariant: entry.contextVariant }),
      ...(member.recipe === 'clone-other' ? { generated: true } : {}),
      ...(entry.pluralForm !== undefined || group.render.format === 'i18next' ? {} : {
        pipePluralForms: group.render.targetForms,
        ...(group.requiredForms.length ? { pipePluralCategories: group.requiredForms } : {}),
        ...(group.countMessage ? { countMessage: true } : {}),
      }),
    })
  }
  const targetPluralForms = [...new Set(groups.flatMap(group => group.requiredForms))]
  return { texts: [...texts.values()], sourceLocale: config.sourceLocale, targetLocale: groups[0]?.locale ?? '', skipReview,
    ...(targetPluralForms.length ? { targetPluralForms } : {}) }
}

export function createGroupedTranslationService(context: GroupedPipelineContext): GroupEngineServices['translate'] {
  return options => runGroupedPipeline(context, options)
}

/** Internal v8 orchestration. Public engine selection stays independent. */
export async function runGroupedPipeline(context: GroupedPipelineContext, options: GroupTranslateOptions = {}): Promise<GroupTranslateResult> {
  const started = Date.now()
  const cwd = resolve(context.cwd ?? process.cwd())
  const parsed = GroupConfigSchema.parse(context.config)
  const config = { ...parsed, outputDir: resolve(cwd, parsed.outputDir), lockFile: resolve(cwd, parsed.lockFile) }
  const { sources, lockFile, configFiles, resources } = await groupedWriteResources(context, config, cwd)

  const execute = async (lease?: WriteLease): Promise<GroupTranslateResult> => {
    if (lease !== undefined) await recoverPendingTransaction({ anchor: lockFile, projectLockPath: lockFile, resources, lease })
    const inspection = await readInspectionSnapshot({ config, sources, cwd, mode: options.resetLock ? 'lock-independent-validation' : 'require-current-lock', policy: { htmlMessages: config.validation.htmlMessages } })
    const originalLock = 'value' in inspection.lock ? inspection.lock.value : undefined
    const planningLock = originalLock ?? emptyGroupLock()
    const configSnapshots = await Promise.all(configFiles.map(async file => snapshotOf(file, await bytesAt(file))))
    const entries = inspection.sources.flatMap(source => source.catalog.entries)
    const trees = new Map(inspection.sources.map(source => [source.catalog.file, source.catalog.tree]))
    const groups = await Promise.all(buildRuntimeGroups(entries, trees, config).map(async group => ({ ...group, outputPath: await canonicalWriteResource(group.outputPath) })))
    const invalidSources = new Set(groups.filter(group => !validateCandidateGroup(group, renderSourceGroupedMessage(group), {
      producer: 'source', htmlMessages: config.validation.htmlMessages,
    }).accepted).map(pair))
    const sourceGroups = await Promise.all(buildSourceRuntimeGroups(entries, trees, config).map(async group => ({ ...group, outputPath: await canonicalWriteResource(group.outputPath) })))
    const artifacts = await planSourceArtifacts(sourceGroups, inspection.sources.map(source => source.catalog), config)
    const canonicalResources = new Map(resources.map(file => [file, file]))
    for (const source of sources) canonicalResources.set(source.file, source.file)
    const orphans: OrphanGroup[] = []
    const active = new Set(groups.map(pair))
    for (const [id, state] of Object.entries(planningLock.groups)) {
      const [namespace, path] = parseGroupId(id)
      for (const locale of Object.keys(state.targets)) {
        if (active.has(pair({ id, locale }))) continue
        const file = await canonicalWriteResource(outputPath(config, locale, namespace))
        // Historical locales/namespaces outside this loaded composition remain untouched.
        if (!inspection.outputs.some(output => output.file === file)) continue
        canonicalResources.set(file, file)
        orphans.push({ id, locale, file, path })
      }
    }
    const plan = planMessageWork({ lock: planningLock, lockFile, outputs: inspection.outputs,
      sourceFiles: sources.map(source => source.file), canonicalResources, sourceArtifacts: artifacts, orphans }, groups, {
      mode: options.mode ?? config.translation.mode, humanEdits: options.includeAdopted ? options.humanEdits : options.humanEdits ?? config.translation.humanEdits,
      force: options.force, includeAdopted: options.includeAdopted, prune: options.prune, resetLock: options.resetLock,
      check: options.check, dry: options.dry, locales: options.locales, keys: options.keys, handWrittenLocales: config.handWrittenLocales,
    })
    const result: GroupTranslateResult = {
      translated: 0, pending: plan.metrics.pending, skipped: plan.metrics.skipped, failed: 0, errors: [], duration: 0,
      toTranslate: plan.metrics.toTranslate, protected: plan.metrics.protected, untracked: plan.metrics.untracked,
      invalid: plan.metrics.invalid, sourceFilesWritten: 0, diagnostics: plan.diagnostics,
      countPending: plan.metrics.countPending, handWritten: config.handWrittenLocales,
    }
    const stop = () => {
      if (options.signal?.aborted) { result.cancelled = true; return true }
      if (options.deadlineAt !== undefined && Date.now() >= options.deadlineAt) { result.deadlineExceeded = true; return true }
      return false
    }
    if (options.check || options.dry) {
      if (options.dry && !options.check && context.estimateOffline !== undefined) {
        const estimates: Record<string, AdapterEstimate> = {}
        for (const locale of config.targetLocales) {
          const work = plan.actions.filter(action => action.kind === 'translate' && action.group.locale === locale && !authoredBlank(action.group)).map(action => action.group)
          if (work.length) estimates[locale] = await context.estimateOffline(requestFor(work, config, config.handWrittenLocales.includes(locale)), config)
        }
        const first = Object.values(estimates)[0]
        if (first) result.estimate = { perLocale: estimates, total: Object.values(estimates).reduce(sumEstimate, { ...first, requests: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, paidEquivalentUsd: 0 }) }
      }
      return { ...result, duration: Date.now() - started }
    }
    if (lease === undefined) throw new Error('Mutating pipeline requires a write lease')
    const values = new Map<string, string>()
    const attemptedGroups = new Set<string>()
    const committedGroups = new Set<string>()
    const failedGroups = new Set<string>()
    const fail = (group: RuntimeGroup, message: string) => {
      if (!attemptedGroups.has(pair(group))) return
      if (failedGroups.has(pair(group))) return
      failedGroups.add(pair(group))
      result.errors.push({ key: group.runtimeKey.map(String).join('.'), locale: group.locale, error: message })
    }
    let adapter: TranslationAdapter | undefined
    const echoMembers = new Map<string, ReadonlySet<string>>()
    const unidentifiedEchoCounts = new Map<string, number>()
    for (const locale of config.targetLocales) {
      if (stop()) break
      const work = plan.actions.filter(action => (action.kind === 'translate' || action.kind === 'raw') && action.group.locale === locale)
      const generated: RuntimeGroup[] = []
      for (const action of work) {
        if (action.kind === 'raw' || authoredBlank(action.group)) {
          attemptedGroups.add(pair(action.group))
          const candidate = renderSourceGroupedMessage(action.group)
          const gate = validateCandidateGroup(action.group, candidate, { producer: 'raw', htmlMessages: config.validation.htmlMessages })
          result.diagnostics.push(...gate.diagnostics)
          if (gate.accepted) values.set(pair(action.group), gate.value)
          else fail(action.group, 'Candidate refused by structural gate')
        } else if (invalidSources.has(pair(action.group))) {
          attemptedGroups.add(pair(action.group))
          fail(action.group, 'Source message is structurally invalid')
        } else generated.push(action.group)
      }
      if (generated.length === 0) continue
      if (adapter === undefined) {
        adapter = context.adapter ?? await context.createAdapter?.(config)
        if (adapter === undefined) throw new Error('Eligible translation work requires an adapter factory')
        const status = await adapter.checkStatus()
        if (!status.available) throw new Error('Translation adapter unavailable')
      }
      if (stop()) break
      const request = requestFor(generated, config, config.handWrittenLocales.includes(locale))
      const maxCostUsd = options.maxCost ?? config.translation.maxCost
      if (maxCostUsd !== undefined) request.budget = { maxCostUsd, spentUsd: result.usage?.total.costUsd ?? 0 }
      for (const group of generated) attemptedGroups.add(pair(group))
      try {
        const response = await adapter.translateBatch(request)
        if (response.usage) {
          const previous = result.usage?.total
          result.usage = { perLocale: { ...result.usage?.perLocale, [locale]: response.usage }, total: previous === undefined ? response.usage : sumUsage(previous, response.usage) }
        }
        const checked = ResponseSchema.parse(response)
        const expected = new Set(request.texts.map(text => text.id))
        if (checked.acceptedEchoIds !== undefined) echoMembers.set(locale, new Set(checked.acceptedEchoIds.filter(id => expected.has(id))))
        else if (checked.acceptedEchoes !== undefined) unidentifiedEchoCounts.set(locale, checked.acceptedEchoes)
        if (checked.reviewFlagged !== undefined) result.reviewFlagged = { ...result.reviewFlagged, [locale]: checked.reviewFlagged }
        if (checked.batchSizeChanges !== undefined) result.batchSizeChanges = { ...result.batchSizeChanges, [locale]: checked.batchSizeChanges }
        const seen = new Set<string>()
        const duplicates = new Set<string>()
        let unknown = false
        for (const item of [...checked.translations, ...(checked.errors ?? [])]) {
          if (!expected.has(item.id)) unknown = true
          if (seen.has(item.id)) duplicates.add(item.id)
          seen.add(item.id)
        }
        const translations = new Map(checked.translations.filter(item => !duplicates.has(item.id)).map(item => [item.id, item.translatedValue]))
        for (const group of generated) {
          if (response.aborted && !unknown && group.memberIds.every(id => !seen.has(id))) {
            attemptedGroups.delete(pair(group))
            continue
          }
          if (unknown || group.memberIds.some(id => !translations.has(id))) { fail(group, 'Invalid, duplicate or missing response member ID'); continue }
          const restored = new Map<string, string>()
          for (const member of group.members) {
            const tokenized = tokenize(member.entry.value, config.interpolation, { protectVueI18nSyntax: group.render.format !== 'i18next' })
            const translated = translations.get(member.id)
            if (translated === undefined) continue
            restored.set(member.id, detokenize(translated, { ...group.render.interpolation,
              ...(group.render.format === 'i18next' ? {} : { escapeLiteral: escapeVueI18nLiteral }) }, tokenized.variableSpacing))
          }
          let candidate = renderGroupedMessage(group, restored)
          if (group.countMessage && group.render.sourceForms === 1) candidate = collapseEqualPipeForms(candidate)
          const gate = validateCandidateGroup(group, candidate, { producer: 'translation', htmlMessages: config.validation.htmlMessages, qa: config.qa })
          result.diagnostics.push(...gate.diagnostics)
          if (gate.accepted) values.set(pair(group), gate.value)
          else fail(group, 'Candidate refused by mandatory gate')
        }
        if (response.aborted) { result.stopped = { reason: response.aborted.reason, message: `Translation stopped by ${response.aborted.reason}`, pending: result.pending }; break }
      } catch {
        for (const group of generated) fail(group, 'Adapter request failed or returned an invalid response')
      }
      if (config.translation.failureMode === 'abort' && result.errors.length) break
    }
    const sourcesBefore = inspection.sources.map(source => ({ file: source.snapshot.file, hash: source.snapshot.hash }))
    let lockSnapshot = snapshotOf(lockFile, inspection.lock.bytes)
    let revision: number | null = originalLock?.revision ?? (inspection.lock.bytes === null ? 0 : null)
    let resetPending = options.resetLock === true
    const outputsBefore = new Map(inspection.outputs.map(output => [output.file, { file: output.file, hash: output.hash ?? null }]))
    const changed = async (snapshot: TransactionSnapshot) => snapshotOf(snapshot.file, await bytesAt(snapshot.file)).hash !== snapshot.hash
    const changedSources = new Set<string>()
    for (const snapshot of [...sourcesBefore, ...configSnapshots]) if (await changed(snapshot)) {
      changedSources.add(snapshot.file)
      result.diagnostics.push({ code: 'SOURCE_CHANGED', file: snapshot.file, severity: 'error', message: 'Planning input changed during translation' })
    }
    const changedOutputs = new Set<string>()
    for (const snapshot of [...outputsBefore.values(), ...plan.sourceArtifacts.map(artifact => snapshotOf(artifact.file, artifact.originalBytes))]) if (await changed(snapshot)) {
      changedOutputs.add(snapshot.file)
      result.diagnostics.push({ code: 'OUTPUT_CHANGED', file: snapshot.file, severity: 'error', message: 'Output changed during translation' })
    }
    const lockChanged = await changed(lockSnapshot)
    const globalChange = configSnapshots.some(snapshot => changedSources.has(snapshot.file)) || lockChanged
    if (lockChanged) result.diagnostics.push({ code: 'LOCK_CHANGED', file: lockFile, severity: 'error', message: 'Project state changed during translation' })
    const affected = (group: RuntimeGroup) => globalChange || changedOutputs.has(group.outputPath) || group.sourceMembers.some(member => changedSources.has(member.entry.file))
    for (const action of plan.actions) if (affected(action.group)) {
      values.delete(pair(action.group))
      if (action.kind === 'translate' || action.kind === 'raw') fail(action.group, lockChanged ? 'LOCK_CHANGED' : changedOutputs.has(action.group.outputPath) ? 'OUTPUT_CHANGED' : 'SOURCE_CHANGED')
    }
    const beforeArrays = new Set(values.keys())
    withholdIncompleteArrays(plan, values)
    for (const action of plan.actions) if (beforeArrays.has(pair(action.group)) && !values.has(pair(action.group))) fail(action.group, 'ARRAY_WORK_INCOMPLETE')
    const dependencies = (work: readonly RuntimeGroup[]) => {
      const files = new Set(work.flatMap(group => group.sourceMembers.map(member => member.entry.file)))
      return [...configSnapshots, ...sourcesBefore.filter(snapshot => files.has(snapshot.file))]
    }
    const artifactDependencies = new Map<string, TransactionSnapshot[]>()
    for (const artifact of plan.sourceArtifacts) {
      const files = new Set<string>()
      for (const source of inspection.sources) {
        if (await canonicalWriteResource(outputPath(config, config.sourceLocale, source.catalog.namespace)) === artifact.file) files.add(source.snapshot.file)
      }
      artifactDependencies.set(artifact.file, [...configSnapshots, ...sourcesBefore.filter(snapshot => files.has(snapshot.file))])
    }
    let recoveryRequired = false
    for (const locale of config.targetLocales) {
      if (options.locales !== undefined && !options.locales.includes(locale)) continue
      const actions = plan.actions.filter(action => action.group.locale === locale && !affected(action.group))
      const patches: { id: string; target?: TargetState }[] = []
      const outputs: TransactionOutput[] = []
      const completed: RuntimeGroup[] = []
      for (const action of actions) {
        const candidate = values.get(pair(action.group))
        if ((action.kind === 'translate' || action.kind === 'raw') && candidate !== undefined) {
          patches.push({ id: action.group.id, target: { inputHash: action.inputHash, valueHash: hash(candidate), origin: 'machine', ...(action.group.countMessage ? { count: true } : {}) } })
          completed.push(action.group)
        } else if (action.kind === 'accept' || action.kind === 'record-drift') patches.push({ id: action.group.id, target: action.state })
      }
      const prunes = plan.prunes.filter(prune => !globalChange && !changedOutputs.has(prune.file) && changedSources.size === 0
        && prune.groups.every(group => group.locale === locale) && prune.required.every(group => values.has(pair(group))))
      for (const prune of prunes) for (const group of prune.groups) patches.push({ id: group.id })
      const files = new Set([...completed.map(group => group.outputPath), ...prunes.map(prune => prune.file)])
      for (const file of files) {
        const snapshot = outputsBefore.get(file)
        if (!snapshot) throw new Error(`Missing original output snapshot: ${file}`)
        outputs.push({ kind: 'runtime', snapshot, groups: groups.filter(group => group.outputPath === file && group.locale === locale),
          values: new Map(completed.filter(group => group.outputPath === file).map(group => [group.id, values.get(pair(group)) ?? ''])),
          prunes: prunes.filter(prune => prune.file === file).map(prune => prune.prune) })
      }
      if (patches.length === 0 && outputs.length === 0 && !resetPending) continue
      // Acceptance without an output mutation still compares the observed output.
      const acceptanceSnapshots = actions.filter(action => action.kind === 'accept' || action.kind === 'record-drift').flatMap(action => {
        const snapshot = outputsBefore.get(action.group.outputPath)
        return snapshot === undefined || files.has(action.group.outputPath) ? [] : [snapshot]
      })
      let durableCommit = false
      let accounted = false
      const accountCommit = () => {
        if (accounted) return
        accounted = true
        result.translated += completed.length
        for (const group of completed) committedGroups.add(pair(group))
        const acceptedMembers = echoMembers.get(locale)
        if (acceptedMembers !== undefined) {
          const ids = completed.filter(group => group.memberIds.some(id => acceptedMembers.has(id))).map(group => group.id)
          result.acceptedEchoIds = { ...result.acceptedEchoIds, [locale]: [...new Set(ids)] }
          result.acceptedEchoes = { ...result.acceptedEchoes, [locale]: new Set(ids).size }
        } else {
          const count = unidentifiedEchoCounts.get(locale)
          const generated = actions.filter(action => action.kind === 'translate' && !authoredBlank(action.group))
          const requested = plan.actions.filter(action => action.kind === 'translate' && action.group.locale === locale && !authoredBlank(action.group))
          if (count !== undefined && generated.length === requested.length && generated.every(action => action.group.members.length === 1 && completed.some(group => group.id === action.group.id))) {
            result.acceptedEchoes = { ...result.acceptedEchoes, [locale]: Math.min(count, generated.length) }
          }
        }
        const satisfied = new Set([...completed.map(pair), ...actions.filter(action => action.kind === 'accept').map(action => pair(action.group))])
        result.pending -= plan.pending.filter(group => satisfied.has(pair(group))).length
      }
      try {
        const committed = await commitGroupTransaction({ locale, sources: [...dependencies(actions.map(action => action.group)), ...acceptanceSnapshots,
          ...(prunes.length || resetPending ? sourcesBefore : [])], outputs,
          project: { snapshot: lockSnapshot, expectedRevision: revision, patches, ...(resetPending ? { resetLock: true } : {}) }, lease,
          barrier: async (point, journal) => {
            if (point === 'committed') {
              // P2 has persisted the final lock and committed journal at this boundary.
              durableCommit = true
              if (journal.afterRevision !== null) revision = journal.afterRevision
              for (const resource of journal.resources) {
                if (resource.path === lockFile) lockSnapshot = { file: lockFile, hash: resource.afterHash }
                else outputsBefore.set(resource.path, { file: resource.path, hash: resource.afterHash })
              }
            }
            await context.transactionBarrier?.(point, journal)
          } })
        if (committed.revision !== null) revision = committed.revision
        resetPending = false
        accountCommit()
      } catch (error) {
        const conflict = error instanceof TransactionError && ['SOURCE_CHANGED', 'OUTPUT_CHANGED', 'LOCK_CHANGED'].includes(error.code)
        recoveryRequired = durableCommit || await bytesAt(transactionJournalPath(lockFile)) !== null
        if (!conflict && !recoveryRequired) throw error
        const code = recoveryRequired ? 'RECOVERY_REQUIRED' : error instanceof TransactionError ? error.code : 'TRANSACTION_FAILED'
        if (durableCommit) accountCommit()
        else for (const group of completed) fail(group, code)
        result.diagnostics.push({ code, file: error instanceof TransactionError ? error.file : lockFile, severity: 'error', message: code })
        if (recoveryRequired) break
      }
    }
    for (const artifact of plan.sourceArtifacts) {
      if (recoveryRequired) break
      const artifactGroups = sourceGroups.filter(group => group.outputPath === artifact.file)
      const inputs = artifactDependencies.get(artifact.file) ?? []
      if (globalChange || changedOutputs.has(artifact.file) || artifactGroups.some(affected) || inputs.some(input => changedSources.has(input.file))) continue
      let durableCommit = false
      try {
        const committed = await commitGroupTransaction({ locale: null, sources: inputs,
          outputs: [{ kind: 'authoring', snapshot: snapshotOf(artifact.file, artifact.originalBytes), bytes: artifact.desiredBytes }],
          project: { snapshot: lockSnapshot, expectedRevision: revision }, lease,
          barrier: async (point, journal) => {
            if (point === 'committed') {
              durableCommit = true
              if (journal.afterRevision !== null) revision = journal.afterRevision
              const lock = journal.resources.find(resource => resource.path === lockFile)
              if (lock) lockSnapshot = { file: lockFile, hash: lock.afterHash }
            }
            await context.transactionBarrier?.(point, journal)
          } })
        if (committed.revision !== null) revision = committed.revision
        result.sourceFilesWritten += Number(committed.changed)
      } catch (error) {
        if (durableCommit) result.sourceFilesWritten++
        recoveryRequired = durableCommit || await bytesAt(transactionJournalPath(lockFile)) !== null
        if (recoveryRequired) result.diagnostics.push({ code: 'RECOVERY_REQUIRED', file: lockFile, severity: 'error', message: 'Source artifact transaction requires recovery' })
        else if (error instanceof TransactionError && ['SOURCE_CHANGED', 'OUTPUT_CHANGED', 'LOCK_CHANGED'].includes(error.code)) result.diagnostics.push({ code: error.code, file: error.file, severity: 'error', message: error.message })
        else throw error
      }
    }
    result.toTranslate = plan.actions.filter(action => action.kind === 'translate' && !committedGroups.has(pair(action.group))).length
    result.failed = failedGroups.size
    if (result.stopped) result.stopped.pending = result.pending
    return { ...result, duration: Date.now() - started }
  }
  return options.check || options.dry ? execute() : withWriteResources(resources, execute, { signal: options.signal })
}

export async function groupedWriteResources(context: Pick<GroupedPipelineContext, 'sources' | 'configFiles'>, config: GroupConfig, cwd: string) {
  const sources = await Promise.all(context.sources.map(async source => ({ ...source, file: await canonicalWriteResource(resolve(cwd, source.file)) })))
  const lockFile = await canonicalWriteResource(config.lockFile)
  const configFiles = await Promise.all((context.configFiles ?? []).map(file => canonicalWriteResource(resolve(cwd, file))))
  const destinations = await Promise.all(sources.flatMap(source => [...config.targetLocales, config.sourceLocale].map(locale => canonicalWriteResource(outputPath(config, locale, source.namespace)))))
  const resources = [...new Set([lockFile, ...destinations])]
  const forbidden = new Set([lockFile, ...configFiles])
  if (configFiles.includes(lockFile) || [...resources, ...sources.map(source => source.file), ...configFiles].some(isReservedTransactionResource) || sources.some(source => forbidden.has(source.file))
    || destinations.some(file => forbidden.has(file))) throw new Error('Output, source, config and lock resource roles collide')

  const targetDestinations = await Promise.all(sources.flatMap(source => config.targetLocales.map(locale => canonicalWriteResource(outputPath(config, locale, source.namespace)))))
  if (targetDestinations.some(file => sources.some(source => source.file === file))) throw new Error('Output aliases source; resource roles collide')
  return { sources, lockFile, configFiles, resources }
}

function authoredBlank(group: RuntimeGroup): boolean {
  return group.render.targetForms === 1 && group.members.length === 1 && group.members[0]?.entry.pluralForm === undefined && group.members[0]?.entry.value.trim() === ''
}
function withholdIncompleteArrays(plan: MessageWorkPlan, values: Map<string, string>): void {
  let changed = true
  while (changed) {
    changed = false
    for (const array of plan.arrays) {
      if (array.required.every(group => values.has(pair(group)))) continue
      for (const group of array.required) if (values.delete(pair(group))) changed = true
    }
  }
}
