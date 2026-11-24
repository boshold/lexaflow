import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { z } from 'zod'
import { GroupConfigSchema } from '../types/group-engine.js'
import { parseGroupedDocument, renderSourceGroupedMessage, type RuntimeValue } from '../emitters/grouped.js'
import { canonicalResourceCache, canonicalWriteResource, writeOwnerLiveness } from '../lock/coordinator.js'
import { inspectTransactionGuards } from '../lock/recovery.js'
import { transactionJournalPath, TransactionJournalSchema } from '../lock/transaction.js'
import { emptyGroupLock, parseGroupLock } from '../lock/v8-codec.js'
import { GroupLockError } from '../lock/v8-errors.js'
import type { GroupLock } from '../lock/v8-schema.js'
import type { MessageDiagnostic, MessagePolicy } from '../types/message-gate.js'
import type { RuntimeGroup } from '../types/runtime-group.js'
import type { SourceCatalog } from '../types/source-tree.js'
import { OUTPUT_PATH_PRESETS, renderPathPattern } from '../utils/path-pattern.js'
import { readOutputSnapshot, readSourceSnapshot, type OutputSnapshot, type SnapshotIO, type SourceSnapshot } from './output-snapshot.js'
import { countMessageHints, isCountHintCandidate } from './count-hints.js'
import { validateCandidateGroup } from './message-gate.js'
import { buildRuntimeGroups, buildSourceRuntimeGroups } from './runtime-groups.js'
import { parseSourceCatalog } from './source-catalog.js'

export interface InspectionRequest {
  config: unknown
  sources: readonly { file: string; namespace: string }[]
  cwd?: string
  mode: 'require-current-lock' | 'lock-independent-validation'
  policy?: Omit<MessagePolicy, 'producer'>
  io?: SnapshotIO
}
export type InspectionLock = {
  file: string
  bytes: Uint8Array | null
} & ({ status: 'absent' | 'current'; value: GroupLock } | { status: 'unsupported' | 'invalid'; error: GroupLockError })
export interface InspectionSnapshot {
  lock: InspectionLock
  sources: { snapshot: SourceSnapshot; catalog: SourceCatalog }[]
  sourceGroups: RuntimeGroup[]
  groups: RuntimeGroup[]
  outputs: OutputSnapshot[]
  diagnostics: MessageDiagnostic[]
  /** Group ids that an existing target value marks as count messages; pass to every further target group build */
  countHints: ReadonlySet<string>
}
export class InspectionSnapshotError extends Error {
  constructor(readonly code: 'CONCURRENT_MODIFICATION' | 'RECOVERY_REQUIRED', readonly paths: readonly string[]) {
    super(`${code}: ${paths.join(', ')}`)
    this.name = 'InspectionSnapshotError'
  }
}
const defaultIO: SnapshotIO = { readFile }
async function optionalBytes(file: string, io: SnapshotIO): Promise<Uint8Array | null> {
  try { return Uint8Array.from(await io.readFile(file)) }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null
    throw error
  }
}
function equalBytes(left: Uint8Array | null, right: Uint8Array | null): boolean {
  return left === null || right === null ? left === right : Buffer.from(left).equals(right)
}
function inspectLock(file: string, bytes: Uint8Array | null): InspectionLock {
  if (bytes === null) return { file, bytes, status: 'absent', value: emptyGroupLock() }
  try { return { file, bytes, status: 'current', value: parseGroupLock(Buffer.from(bytes).toString('utf8'), file) } }
  catch (error) {
    if (!(error instanceof GroupLockError)) throw error
    return { file, bytes, status: error.code === 'LOCK_UNSUPPORTED_VERSION' ? 'unsupported' : 'invalid', error }
  }
}

/** Read-only structural inspection; freshness requires the explicit current-lock mode. */
export async function readInspectionSnapshot(request: InspectionRequest): Promise<InspectionSnapshot> {
  z.enum(['require-current-lock', 'lock-independent-validation']).parse(request.mode)
  const parsed = GroupConfigSchema.parse(request.config)
  const cwd = resolve(request.cwd ?? process.cwd())
  const config = { ...parsed, outputDir: resolve(cwd, parsed.outputDir) }
  const io = request.io ?? defaultIO
  const lockFile = await canonicalWriteResource(resolve(cwd, config.lockFile))
  const sourceFiles = await Promise.all(request.sources.map(async source => ({
    ...source, file: await canonicalWriteResource(resolve(cwd, source.file)),
  })))
  const paths = new Set([lockFile, ...sourceFiles.map(source => source.file)])
  for (let attempt = 0; attempt < 3; attempt++) {
    const markers = new Map<string, Uint8Array | null>()
    const captureJournal = async (file: string) => {
      const journal = transactionJournalPath(file)
      if (!markers.has(journal)) markers.set(journal, await optionalBytes(journal, io))
    }
    for (const file of paths) await captureJournal(file)
    const lockBytes = await optionalBytes(lockFile, io)
    const lock = inspectLock(lockFile, lockBytes)
    const captured = new Map<string, Uint8Array | null>([[lockFile, lockBytes]])
    let changed = false
    const retain = (file: string, bytes: Uint8Array | null) => {
      if (captured.has(file) && !equalBytes(captured.get(file) ?? null, bytes)) changed = true
      else captured.set(file, bytes)
    }
    const sources: InspectionSnapshot['sources'] = []
    const outputs: OutputSnapshot[] = []
    const diagnostics: MessageDiagnostic[] = []
    let groups: RuntimeGroup[] = []
    let sourceGroups: RuntimeGroup[] = []
    let countHints: ReadonlySet<string> = new Set()
    let failure: { error: unknown } | undefined
    try {
      for (const source of sourceFiles) {
        const snapshot = await readSourceSnapshot(source.file, io)
        retain(source.file, snapshot.bytes)
        const catalog = parseSourceCatalog(source.file, snapshot.content, { namespace: source.namespace, cwd, contextSeparator: config.contextSeparator })
        sources.push({ snapshot, catalog })
      }
      const entries = sources.flatMap(source => source.catalog.entries)
      const trees = new Map(sources.map(source => [source.catalog.file, source.catalog.tree]))
      sourceGroups = buildSourceRuntimeGroups(entries, trees, config)
      for (const group of sourceGroups) {
        diagnostics.push(...validateCandidateGroup(group, renderSourceGroupedMessage(group),
          { ...request.policy, producer: 'source' }).diagnostics)
      }
      const files = new Map<string, Uint8Array | null>()
      for (const source of sourceFiles) {
        for (const locale of config.targetLocales) {
          files.set(await canonicalWriteResource(resolve(renderPathPattern(
            config.output.path ?? OUTPUT_PATH_PRESETS[config.output.namespaceMode],
            { outputDir: config.outputDir, locale, namespace: source.namespace },
          ))), null)
        }
      }
      const canonicalOutput = canonicalResourceCache()
      const baseGroups = await Promise.all(buildRuntimeGroups(entries, trees, config)
        .map(async group => ({ ...group, outputPath: await canonicalOutput(group.outputPath) })))
      for (const group of baseGroups) files.set(group.outputPath, null)
      const documents = new Map<string, RuntimeValue>()
      const hintFiles = new Set(baseGroups.filter(isCountHintCandidate).map(group => group.outputPath))
      for (const file of files.keys()) {
        paths.add(file)
        await captureJournal(file)
        // Retain failed parser input too, so transient invalid bytes can retry.
        const bytes = await optionalBytes(file, io)
        retain(file, bytes)
        files.set(file, bytes)
        if (bytes === null || !hintFiles.has(file)) continue
        try { documents.set(file, parseGroupedDocument(Buffer.from(bytes).toString('utf8'))) } catch { /* reported by readOutputSnapshot */ }
      }
      countHints = countMessageHints(baseGroups, group => documents.get(group.outputPath), config)
      groups = countHints.size === 0 ? baseGroups : await Promise.all(buildRuntimeGroups(entries, trees, config, countHints)
        .map(async group => ({ ...group, outputPath: await canonicalOutput(group.outputPath) })))
      const byFile = new Map<string, typeof groups>([...files.keys()].map(file => [file, []]))
      for (const group of groups) byFile.get(group.outputPath)?.push(group)
      for (const [file, definitions] of byFile) {
        const bytes = files.get(file) ?? null
        const output = await readOutputSnapshot(file, definitions, {
          policy: request.policy, io: { readFile: async () => {
            if (bytes === null) throw Object.assign(new Error('Absent'), { code: 'ENOENT' })
            return bytes
          } },
        })
        outputs.push(output)
        diagnostics.push(...output.diagnostics)
      }
    } catch (error) { failure = { error } }
    for (const [file, bytes] of captured) {
      if (!equalBytes(bytes, await optionalBytes(file, io))) changed = true
    }
    for (const [file, bytes] of markers) {
      if (!equalBytes(bytes, await optionalBytes(file, io))) changed = true
    }
    if (changed) continue
    let abandoned = false
    let active = false
    for (const bytes of markers.values()) {
      if (bytes === null) continue
      let raw: unknown
      try { raw = JSON.parse(Buffer.from(bytes).toString('utf8')) }
      catch { throw new InspectionSnapshotError('RECOVERY_REQUIRED', [...markers.keys()]) }
      const journal = TransactionJournalSchema.safeParse(raw)
      if (!journal.success) throw new InspectionSnapshotError('RECOVERY_REQUIRED', [...markers.keys()])
      const guards = await inspectTransactionGuards(journal.data)
      if (guards.some(guard => guard.state === 'unknown'
        || guard.owner !== null && writeOwnerLiveness(guard.owner) !== 'dead')) active = true
      else abandoned = true
    }
    // Guard probing may cross journal cleanup or recovery-owner rebinding.
    for (const [file, bytes] of markers) {
      if (!equalBytes(bytes, await optionalBytes(file, io))) changed = true
    }
    if (changed || active) continue
    if (abandoned) throw new InspectionSnapshotError('RECOVERY_REQUIRED', [...markers.keys()])
    if (failure !== undefined) throw failure.error
    if (request.mode === 'require-current-lock' && (lock.status === 'invalid' || lock.status === 'unsupported')) throw lock.error
    return { lock, sources, sourceGroups, groups, outputs, diagnostics, countHints }
  }
  throw new InspectionSnapshotError('CONCURRENT_MODIFICATION', [...paths])
}
