import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { z } from 'zod'
import { GroupEngineError } from '../api/group-engine.js'
import { canonicalWriteResource, withWriteResources, type WriteLease } from '../lock/coordinator.js'
import { recoverPendingTransaction } from '../lock/recovery.js'
import { commitGroupTransaction, isReservedTransactionResource, transactionJournalPath, TransactionError, type GroupTransactionPlan, type TransactionSnapshot } from '../lock/transaction.js'
import type { TargetState } from '../lock/v8-schema.js'
import type { AdoptLocaleResult, AdoptOptions } from '../types/engine.js'
import { GroupConfigSchema, type AdoptResult, type GroupEngineServices } from '../types/group-engine.js'
import { OUTPUT_PATH_PRESETS, renderPathPattern } from '../utils/path-pattern.js'
import { unreadableLockReplaced } from './lock-reset.js'
import { readInspectionSnapshot } from './inspection-snapshot.js'
import { groupInputHash } from './runtime-groups.js'

export interface GroupedAdoptContext {
  config: unknown
  sources: readonly { file: string; namespace: string }[]
  cwd?: string
  configFiles?: readonly string[]
  transactionBarrier?: GroupTransactionPlan['barrier']
}
const OptionsSchema = z.strictObject({ locales: z.array(z.string().min(1)).min(1), dry: z.boolean().optional(), resetLock: z.boolean().optional(),
  origin: z.enum(['baseline', 'machine']).optional() })
const fingerprint = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')
async function snapshot(file: string): Promise<TransactionSnapshot> {
  try { return { file, hash: fingerprint(await readFile(file)) } }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return { file, hash: null }
    throw error
  }
}
function resetCounts(counts: AdoptLocaleResult): void {
  counts.adopted = 0
  counts.handEdited = 0
  counts.origins = { machine: 0, baseline: 0, human: 0 }
}

export function createGroupedAdoptionService(context: GroupedAdoptContext): GroupEngineServices['adopt'] {
  return options => adoptGroupedOutputs(context, options)
}

export async function adoptGroupedOutputs(context: GroupedAdoptContext, input: AdoptOptions): Promise<AdoptResult> {
  const parsedOptions = OptionsSchema.safeParse(input)
  if (!parsedOptions.success) throw new GroupEngineError({ code: 'INVALID_OPTIONS', exitCode: 2, message: 'Adoption requires a nonempty explicit target locale list' })
  const options = parsedOptions.data
  const cwd = resolve(context.cwd ?? process.cwd())
  const parsed = GroupConfigSchema.parse(context.config)
  const config = { ...parsed, outputDir: resolve(cwd, parsed.outputDir), lockFile: resolve(cwd, parsed.lockFile) }
  const locales = [...new Set(options.locales)]
  if (locales.some(locale => locale === config.sourceLocale || !config.targetLocales.includes(locale))) {
    throw new GroupEngineError({ code: 'INVALID_OPTIONS', exitCode: 2, message: 'Adoption locales must be configured target locales, excluding the source locale' })
  }
  const machine = options.origin === 'machine'
  const handWritten = locales.filter(locale => config.handWrittenLocales.includes(locale))
  if (machine && handWritten.length > 0) {
    throw new GroupEngineError({ code: 'INVALID_OPTIONS', exitCode: 2,
      message: `Adoption with origin machine is refused for hand-written locales: ${handWritten.join(', ')}` })
  }
  const lockFile = await canonicalWriteResource(config.lockFile)
  const sources = await Promise.all(context.sources.map(async source => ({ ...source, file: await canonicalWriteResource(resolve(cwd, source.file)) })))
  const configFiles = await Promise.all((context.configFiles ?? []).map(file => canonicalWriteResource(resolve(cwd, file))))
  const outputs = await Promise.all(sources.flatMap(source => [...config.targetLocales, config.sourceLocale].map(locale => canonicalWriteResource(resolve(renderPathPattern(
    config.output.path ?? OUTPUT_PATH_PRESETS[config.output.namespaceMode], { outputDir: config.outputDir, locale, namespace: source.namespace },
  ))))))
  const resources = [...new Set([lockFile, ...outputs])]
  const inputs = new Set([...sources.map(source => source.file), ...configFiles])
  if (inputs.has(lockFile) || outputs.some(file => inputs.has(file) || file === lockFile)
    || [...resources, ...inputs].some(isReservedTransactionResource)) {
    throw new GroupEngineError({ code: 'OUTPUT_COLLISION', exitCode: 2, message: 'Output, source, config and lock resource roles collide' })
  }
  const execute = async (lease?: WriteLease): Promise<AdoptResult> => {
    if (lease) await recoverPendingTransaction({ anchor: lockFile, projectLockPath: lockFile, resources, lease })
    const inspection = await readInspectionSnapshot({ config, sources, cwd,
      mode: options.resetLock ? 'lock-independent-validation' : 'require-current-lock', policy: { htmlMessages: config.validation.htmlMessages } })
    const original = 'value' in inspection.lock ? inspection.lock.value : undefined
    const result: AdoptResult = { locales: [], cleared: 0, written: false, invalid: 0, diagnostics: inspection.diagnostics.filter(diagnostic => diagnostic.locale === undefined || locales.includes(diagnostic.locale)) }
    const sourceSnapshots = [...inspection.sources.map(source => ({ file: source.snapshot.file, hash: source.snapshot.hash })),
      ...await Promise.all(configFiles.map(snapshot))]
    let lockSnapshot: TransactionSnapshot = { file: lockFile, hash: inspection.lock.bytes === null ? null : fingerprint(inspection.lock.bytes) }
    let revision = original?.revision ?? null
    const resetLock = options.resetLock === true
    let replaceUnreadableLock = resetLock && inspection.lock.status !== 'current' && inspection.lock.status !== 'absent'
    const plans = locales.map(locale => {
      const origins = { machine: 0, baseline: 0, human: 0 }
      const counts: AdoptLocaleResult = { locale, adopted: 0, handEdited: 0, unchanged: 0, missing: 0, origins }
      result.locales.push(counts)
      const add = (id: string, target: TargetState) => {
        counts.adopted++
        origins[target.origin]++
        patches.push({ id, target })
      }
      const patches: { id: string; target: TargetState }[] = []
      for (const output of inspection.outputs) for (const group of output.groups) {
        if (group.locale !== locale) continue
        if (!group.present) { counts.missing++; continue }
        if (!group.valid || group.observedHash === undefined) { result.invalid++; continue }
        const state = options.resetLock ? undefined : original?.groups[group.id]?.targets[locale]
        const inputHash = groupInputHash(group)
        const sameValue = state?.valueHash === group.observedHash
        // A recorded machine value stays as it is, also when stale, so a normal run refreshes it.
        if (machine && sameValue && state?.origin === 'machine') { counts.unchanged++; continue }
        // A baseline keeps its recorded input, so a source change since adoption stays pending.
        if (machine && sameValue && state?.origin === 'baseline') { add(group.id, { ...state, origin: 'machine' }); continue }
        if (sameValue && !state.meaningConflict && state.inputHash === inputHash && (!group.countMessage || state.count)) {
          counts.unchanged++
          continue
        }
        if (state !== undefined && !sameValue) counts.handEdited++
        add(group.id, { valueHash: group.observedHash, inputHash,
          origin: state === undefined ? machine ? 'machine' : 'baseline' : 'human', ...(group.countMessage ? { count: true } : {}) })
      }
      return { locale, counts, patches }
    })
    let stopped = false
    for (const { locale, counts, patches } of plans) {
      if (stopped) { resetCounts(counts); continue }
      if (options.dry || patches.length === 0 && !resetLock) continue
      if (!lease) throw new Error('Mutating adoption requires a write lease')
      let durableCommit = false
      try {
        const committed = await commitGroupTransaction({ locale, sources: sourceSnapshots,
          outputs: inspection.outputs.filter(output => output.bytes !== undefined && output.groups.some(group => group.locale === locale))
            .flatMap(output => output.bytes === undefined ? [] : [{ kind: 'authoring' as const,
              snapshot: { file: output.file, hash: output.hash ?? null }, bytes: output.bytes }]),
          project: { snapshot: lockSnapshot, expectedRevision: revision ?? (inspection.lock.bytes === null ? 0 : null), patches,
            ...(resetLock ? { resetLock: true } : {}) }, lease,
          barrier: async (point, journal) => {
            if (point === 'committed') {
              durableCommit = true
              result.written = true
              revision = journal.afterRevision
              const resource = journal.resources.find(resource => resource.path === lockFile)
              if (resource) lockSnapshot = { file: lockFile, hash: resource.afterHash }
            }
            await context.transactionBarrier?.(point, journal)
          } })
        result.written ||= committed.changed
        revision = committed.revision
        if (resetLock && original !== undefined) result.cleared += Object.values(original.groups).filter(group => Object.hasOwn(group.targets, locale)).length
        if (replaceUnreadableLock) {
          replaceUnreadableLock = false
          result.diagnostics.push(unreadableLockReplaced(lockFile, config.targetLocales, locales))
        }
      } catch (error) {
        const recoveryRequired = durableCommit || (await snapshot(transactionJournalPath(lockFile))).hash !== null
        if (recoveryRequired) result.diagnostics.push({ code: 'RECOVERY_REQUIRED', file: lockFile, severity: 'error', message: 'Adoption transaction requires recovery' })
        if (error instanceof TransactionError) result.diagnostics.push({ code: error.code, file: error.file, severity: 'error', message: error.code })
        else if (!recoveryRequired) throw error
        if (!durableCommit) resetCounts(counts)
        stopped = true
      }
    }
    return result
  }
  return options.dry ? execute() : withWriteResources(resources, execute)
}
