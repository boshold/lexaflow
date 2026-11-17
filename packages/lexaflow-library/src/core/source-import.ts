import { stat } from 'node:fs/promises'
import { extname, resolve } from 'node:path'
import { GroupEngineError } from '../api/group-engine.js'
import { parseGroupedDocument } from '../emitters/grouped.js'
import { canonicalWriteResource, withWriteResources, WriteResourceError } from '../lock/coordinator.js'
import { recoverPendingTransaction, RecoveryConflictError } from '../lock/recovery.js'
import { commitGroupTransaction, isReservedTransactionResource, transactionJournalPath, TransactionError, type GroupTransactionPlan } from '../lock/transaction.js'
import { parseSourceFile, serializeSourceFile } from '../parsers/detect.js'
import { GroupImportOptionsSchema, type GroupImportOptions, type GroupImportResult } from '../types/group-engine.js'
import { readSourceSnapshot, type SourceSnapshot } from './output-snapshot.js'
import { convertRuntimeToSource, RuntimeSourceConversionError } from './runtime-source-conversion.js'

export interface SourceImportContext {
  knownSource?: unknown
  transactionBarrier?: GroupTransactionPlan['barrier']
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code
}

async function destinationSnapshot(file: string): Promise<SourceSnapshot | null> {
  try { return await readSourceSnapshot(file) }
  catch (error) { if (hasCode(error, 'ENOENT')) return null; throw error }
}

function invalid(file: string, message: string): never {
  throw new GroupEngineError({ code: 'INVALID_OPTIONS', exitCode: 2, file, message })
}

/** Config-free authoring import; no project state or provider is involved. */
export async function importRuntimeCatalog(input: GroupImportOptions, context: SourceImportContext = {}): Promise<GroupImportResult> {
  try { return await importCatalog(input, context) }
  catch (error) {
    if (error instanceof GroupEngineError) throw error
    if (error instanceof RuntimeSourceConversionError) {
      throw new GroupEngineError({ code: error.code, exitCode: 2, message: error.message })
    }
    if (error instanceof TransactionError || error instanceof RecoveryConflictError || error instanceof WriteResourceError) {
      throw new GroupEngineError({ code: error.code, exitCode: 3, message: 'Import persistence refused; original snapshots or recovery evidence require attention' })
    }
    throw new GroupEngineError({ code: 'IMPORT_FAILED', exitCode: 3, message: 'Unable to read or persist import files' })
  }
}

async function importCatalog(input: GroupImportOptions, context: SourceImportContext): Promise<GroupImportResult> {
  const parsed = GroupImportOptionsSchema.safeParse(input)
  if (!parsed.success) invalid('', 'Import requires a supported format, input and output')
  const options = parsed.data
  const cwd = resolve(options.cwd ?? process.cwd())
  const inputPath = resolve(cwd, options.input)
  const outputPath = resolve(cwd, options.output)
  if (!['.json', '.json5', '.yaml', '.yml'].includes(extname(outputPath).toLowerCase())) {
    invalid(outputPath, 'Import destination must use JSON, JSON5 or YAML')
  }
  const [source, destination] = await Promise.all([canonicalWriteResource(inputPath), canonicalWriteResource(outputPath)])
  if ([inputPath, outputPath, source, destination].some(isReservedTransactionResource)) {
    invalid(outputPath, 'Import paths cannot use reserved transaction artifacts')
  }
  if (source === destination) invalid(outputPath, 'Import input and destination must be distinct')
  const [sourceStat, destinationStat] = await Promise.all([
    stat(source), stat(destination).catch(error => { if (hasCode(error, 'ENOENT')) return null; throw error }),
  ])
  if (!sourceStat.isFile() || destinationStat !== null && !destinationStat.isFile()) invalid(outputPath, 'Import paths must be regular files')
  if (destinationStat !== null && sourceStat.dev === destinationStat.dev && sourceStat.ino === destinationStat.ino) {
    invalid(outputPath, 'Import input and destination cannot alias the same file')
  }
  let completed: GroupImportResult | undefined
  try {
    return await withWriteResources([source, destination], async (lease) => {
      const assertAliases = async () => {
        const current = await Promise.all([canonicalWriteResource(inputPath), canonicalWriteResource(outputPath)])
        if (current[0] !== source || current[1] !== destination) invalid(outputPath, 'Import file aliases changed after planning')
      }
      await assertAliases()
      await recoverPendingTransaction({ anchor: destination, projectLockPath: null, resources: [destination], lease })
      const [originalInput, originalOutput] = await Promise.all([readSourceSnapshot(inputPath), destinationSnapshot(outputPath)])
      let runtime: unknown
      try { runtime = parseGroupedDocument(originalInput.content) }
      catch { throw new GroupEngineError({ code: 'SOURCE_INVALID', exitCode: 2, file: inputPath, message: 'Import input must contain a valid JSON runtime catalog' }) }
      const converted = convertRuntimeToSource(runtime, {
        format: options.format, file: outputPath, cwd,
        ...(options.locale === undefined ? {} : { locale: options.locale }),
        ...(context.knownSource === undefined ? {} : { knownSource: context.knownSource }),
      })
      const bytes = serializeSourceFile(outputPath, converted.source)
      convertRuntimeToSource(runtime, { format: options.format, file: outputPath, cwd,
        ...(options.locale === undefined ? {} : { locale: options.locale }), knownSource: parseSourceFile(outputPath, bytes) })
      let durableCommit = false
      try {
        const receipt = await commitGroupTransaction({
          locale: null, project: null, lease, sources: [originalInput],
          outputs: [{ kind: 'authoring', snapshot: { file: outputPath, hash: originalOutput?.hash ?? null }, bytes }],
          barrier: async (point, journal) => {
            if (point === 'committed') durableCommit = true
            await context.transactionBarrier?.(point, journal)
            await assertAliases()
          },
        })
        completed = { imported: converted.imported, written: receipt.changed, diagnostics: [] }
        return completed
      } catch (error) {
        if (durableCommit || await destinationSnapshot(transactionJournalPath(destination)) !== null) {
          completed = { imported: converted.imported, written: durableCommit, diagnostics: [{ code: 'RECOVERY_REQUIRED', file: outputPath, severity: 'error', message: 'Import transaction requires local recovery' }] }
          return completed
        }
        throw error
      }
    })
  } catch (error) {
    if (completed?.written) return { ...completed, diagnostics: [{ code: 'RECOVERY_REQUIRED', file: outputPath, severity: 'error', message: 'Import committed but resource cleanup requires attention' }] }
    throw error
  }
}
