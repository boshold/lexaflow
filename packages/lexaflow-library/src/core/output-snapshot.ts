import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { z } from 'zod'
import { parseGroupedDocument, readGroupedValue, type GroupedObservation, type RuntimeValue } from '../emitters/grouped.js'
import { RuntimeGroupSchema, type ObservedRuntimeGroup, type RuntimeGroup } from '../types/runtime-group.js'
import type { MessageDiagnostic, MessagePolicy } from '../types/message-gate.js'
import { validateCandidateGroup } from './message-gate.js'
import { splitPipePluralForms } from './tokenizer.js'

export interface SnapshotIO {
  readFile: (file: string) => Promise<Uint8Array>
}

export interface SourceSnapshot {
  file: string
  bytes: Uint8Array
  content: string
  hash: string
}

export interface OutputGroupObservation extends GroupedObservation {
  formCount?: number
  collapsedCount?: boolean
}

export interface OutputSnapshot {
  file: string
  present: boolean
  bytes?: Uint8Array
  content?: string
  hash?: string
  document?: RuntimeValue
  groups: ObservedRuntimeGroup[]
  observations: ReadonlyMap<string, OutputGroupObservation>
  diagnostics: MessageDiagnostic[]
}

export interface OutputSnapshotOptions {
  io?: SnapshotIO
  policy?: Omit<MessagePolicy, 'producer'>
}

export class OutputSnapshotError extends Error {
  readonly code = 'OUTPUT_INVALID'

  constructor(readonly file: string, message: string, options?: ErrorOptions) {
    super(`${file}: ${message}`, options)
    this.name = 'OutputSnapshotError'
  }
}

const defaultIO: SnapshotIO = { readFile }
const IOErrorSchema = z.object({ code: z.string() })

function fingerprint(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

async function capture(file: string, io: SnapshotIO): Promise<SourceSnapshot> {
  const bytes = Uint8Array.from(await io.readFile(file))
  return { file, bytes, content: Buffer.from(bytes).toString('utf8'), hash: fingerprint(bytes) }
}

export async function readSourceSnapshot(file: string, io: SnapshotIO = defaultIO): Promise<SourceSnapshot> {
  return capture(resolve(z.string().min(1).parse(file)), io)
}

export async function readOutputSnapshot(
  file: string, inputGroups: readonly RuntimeGroup[], options: OutputSnapshotOptions = {},
): Promise<OutputSnapshot> {
  const path = resolve(z.string().min(1).parse(file))
  const definitions = RuntimeGroupSchema.array().parse(inputGroups)
  const ids = new Set<string>()
  for (const group of definitions) {
    if (resolve(group.outputPath) !== path || ids.has(group.id)) {
      throw new OutputSnapshotError(path, 'Groups must have unique identities and belong to this output file')
    }
    ids.add(group.id)
  }
  let captured: SourceSnapshot | undefined
  try {
    captured = await capture(path, options.io ?? defaultIO)
  } catch (cause) {
    const error = IOErrorSchema.safeParse(cause)
    if (!error.success || error.data.code !== 'ENOENT') {
      throw new OutputSnapshotError(path, 'Unable to read existing output', { cause })
    }
  }
  let document: RuntimeValue | undefined
  if (captured !== undefined) {
    try { document = parseGroupedDocument(captured.content) }
    catch (cause) { throw new OutputSnapshotError(path, 'Existing output is not a valid runtime document', { cause }) }
  }
  const observations = new Map<string, OutputGroupObservation>()
  const diagnostics: MessageDiagnostic[] = []
  const groups = definitions.map((group): ObservedRuntimeGroup => {
    const observation: OutputGroupObservation = document === undefined ? { present: false } : readGroupedValue(document, group.runtimeKey)
    observations.set(group.id, observation)
    const observed: ObservedRuntimeGroup = { ...group, present: observation.present, valid: false }
    if (!observation.present) return observed
    const diagnostic = (code: string, message: string) => {
      diagnostics.push({ code, message, severity: 'error', id: group.id, locale: group.locale, key: JSON.stringify(group.runtimeKey) })
    }
    if (observation.blockedAt !== undefined) {
      diagnostic('OUTPUT_PATH_BLOCKED', `Existing value blocks path at ${JSON.stringify(observation.blockedAt)}`)
      return observed
    }
    if (typeof observation.value !== 'string') {
      diagnostic('OUTPUT_VALUE_INVALID', 'Expected a runtime message string')
      return observed
    }
    observed.observedValue = observation.value
    observed.observedHash = fingerprint(observation.value)
    const validation = validateCandidateGroup(group, observation.value, { ...options.policy, producer: 'adopt' })
    diagnostics.push(...validation.diagnostics)
    observed.valid = validation.accepted
    if (group.render.format !== 'i18next') {
      observation.formCount = splitPipePluralForms(observation.value).length
      observation.collapsedCount = group.countMessage && group.render.targetForms > 1 && observation.formCount === 1
      if (observation.collapsedCount) diagnostics.push({
        code: 'COUNT_MESSAGE_UNVERIFIED', severity: 'warning', id: group.id, locale: group.locale,
        key: JSON.stringify(group.runtimeKey), message: 'Collapsed count message requires separate acceptance evidence',
      })
    }
    return observed
  })
  return {
    file: path, present: captured !== undefined,
    ...(captured === undefined ? {} : { bytes: captured.bytes, content: captured.content, hash: captured.hash }),
    ...(document === undefined ? {} : { document }),
    groups, observations, diagnostics,
  }
}
