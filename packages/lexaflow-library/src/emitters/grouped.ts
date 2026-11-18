import { z } from 'zod'
import { collapseEqualPipeForms, detokenize, splitPipePluralForms, tokenize } from '../core/tokenizer.js'
import { RuntimeGroupSchema, type RuntimeGroup } from '../types/runtime-group.js'
import { SourceMetadataSchema, SourcePathSchema, SourceTreeSchema, type SourcePath, type SourceTree } from '../types/source-tree.js'
import { compareCodeUnits } from '../utils/compare.js'
import { escapeVueI18nLiteral } from './utils.js'

export type RuntimeValue = string | number | boolean | null | RuntimeValue[] | { [key: string]: RuntimeValue }
export type RuntimeObject = { [key: string]: RuntimeValue }

export const RuntimeValueSchema: z.ZodType<RuntimeValue> = z.lazy(() => z.union([
  z.string(), z.number(), z.boolean(), z.null(), z.array(RuntimeValueSchema),
  z.preprocess((input) => {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return undefined
    const prototype: unknown = Object.getPrototypeOf(input)
    const entries: [string, unknown][] = Object.entries(input)
    return prototype === Object.prototype || prototype === null ? entries : undefined
  }, z.array(z.tuple([z.string(), RuntimeValueSchema]))).transform(entries => Object.fromEntries(entries)),
]))

export interface GroupedObservation {
  present: boolean
  value?: RuntimeValue
  blockedAt?: SourcePath
}

export interface RuntimeContainer {
  path: SourcePath
  kind: 'object' | 'array'
}

export interface GroupedEmitOptions {
  existing?: RuntimeValue
  containers?: readonly RuntimeContainer[]
  indent?: number
  sortKeys?: boolean
}

export type GroupedOutputErrorCode = 'OUTPUT_INVALID' | 'OUTPUT_COLLISION' | 'GROUP_INCOMPLETE' | 'UNKNOWN_GROUP'

export class GroupedOutputError extends Error {
  constructor(readonly code: GroupedOutputErrorCode, readonly path: SourcePath, detail: string) {
    super(`${code} ${JSON.stringify(path)}: ${detail}`)
    this.name = 'GroupedOutputError'
  }
}

function objectValue(value: RuntimeValue): value is RuntimeObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validatePath(input: readonly (string | number)[]): SourcePath {
  const path = SourcePathSchema.parse(input)
  if (path.some(segment => typeof segment === 'number' && segment > 4_294_967_294)) {
    throw new GroupedOutputError('OUTPUT_INVALID', path, 'Array index exceeds the JSON array range')
  }
  return path
}

function validateDocument(input: unknown): RuntimeValue {
  const active = new WeakSet<object>()
  function checkCycles(value: unknown): void {
    if (typeof value !== 'object' || value === null) return
    if (active.has(value)) throw new GroupedOutputError('OUTPUT_INVALID', [], 'Cyclic output is unsupported')
    active.add(value)
    const children: unknown[] = Object.values(value)
    for (const child of children) checkCycles(child)
    active.delete(value)
  }
  checkCycles(input)
  const parsed = RuntimeValueSchema.safeParse(input)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const path = issue?.path.filter((segment): segment is string | number => typeof segment === 'string' || typeof segment === 'number') ?? []
    throw new GroupedOutputError('OUTPUT_INVALID', path, issue?.message ?? 'Invalid runtime document')
  }
  return parsed.data
}

export function parseGroupedDocument(content: string): RuntimeValue {
  let input: unknown
  try {
    input = JSON.parse(content)
  } catch {
    throw new GroupedOutputError('OUTPUT_INVALID', [], 'Existing output is not valid JSON')
  }
  return validateDocument(input)
}

export function readGroupedValue(document: RuntimeValue, input: readonly (string | number)[]): GroupedObservation {
  const path = validatePath(input)
  let current = document
  for (const [index, segment] of path.entries()) {
    if (Array.isArray(current)) {
      if (typeof segment !== 'number') return { present: true, value: current, blockedAt: path.slice(0, index) }
      if (!Object.hasOwn(current, segment)) return { present: false }
      const next = current[segment]
      if (next === undefined) throw new GroupedOutputError('OUTPUT_INVALID', path.slice(0, index + 1), 'Sparse output array')
      current = next
    } else if (objectValue(current)) {
      if (typeof segment !== 'string') return { present: true, value: current, blockedAt: path.slice(0, index) }
      if (!Object.hasOwn(current, segment)) return { present: false }
      const next = current[segment]
      if (next === undefined) throw new GroupedOutputError('OUTPUT_INVALID', path.slice(0, index + 1), 'Undefined output value')
      current = next
    } else return { present: true, value: current, blockedAt: path.slice(0, index) }
  }
  return { present: true, value: current }
}

function childValue(container: RuntimeValue[] | RuntimeObject, segment: string | number): RuntimeValue | undefined {
  return Array.isArray(container) ? typeof segment === 'number' ? container[segment] : undefined
    : typeof segment === 'string' ? container[segment] : undefined
}

function setPath(document: RuntimeValue, path: SourcePath, value: RuntimeValue, containerOnly = false): void {
  if (path.length === 0) throw new GroupedOutputError('OUTPUT_COLLISION', path, 'A message requires a nonempty runtime path')
  let current = document
  for (const [index, segment] of path.entries()) {
    const final = index === path.length - 1
    let container: RuntimeValue[] | RuntimeObject
    if (Array.isArray(current) && typeof segment === 'number') container = current
    else if (objectValue(current) && typeof segment === 'string') container = current
    else throw new GroupedOutputError('OUTPUT_COLLISION', path.slice(0, index), 'Existing output container blocks this typed path')
    const previous = Object.hasOwn(container, segment) ? childValue(container, segment) : undefined
    const expectedArray = typeof path[index + 1] === 'number'
    if (final) {
      if (containerOnly && previous !== undefined) {
        if (Array.isArray(value) ? !Array.isArray(previous) : !objectValue(previous)) {
          throw new GroupedOutputError('OUTPUT_COLLISION', path, 'Existing value blocks the required container')
        }
        return
      }
      if (previous !== undefined && typeof previous === 'object' && previous !== null) {
        throw new GroupedOutputError('OUTPUT_COLLISION', path, 'Replacing a container requires an explicit complete shape plan')
      }
      Object.defineProperty(container, segment, { value, writable: true, enumerable: true, configurable: true })
      return
    }
    if (previous === undefined) {
      const child: RuntimeValue = expectedArray ? [] : {}
      Object.defineProperty(container, segment, { value: child, writable: true, enumerable: true, configurable: true })
      current = child
    } else {
      if (expectedArray ? !Array.isArray(previous) : !objectValue(previous)) {
        throw new GroupedOutputError('OUTPUT_COLLISION', path.slice(0, index + 1), 'Existing value blocks the required container')
      }
      current = previous
    }
  }
}

function requireDenseArrays(value: RuntimeValue, path: SourcePath = []): void {
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) {
      const child = value[index]
      if (!Object.hasOwn(value, index) || child === undefined) throw new GroupedOutputError('GROUP_INCOMPLETE', [...path, index], 'Array work would create a hole')
      requireDenseArrays(child, [...path, index])
    }
  } else if (objectValue(value)) for (const [key, child] of Object.entries(value)) requireDenseArrays(child, [...path, key])
}

function groupDefinitions(input: readonly RuntimeGroup[]): RuntimeGroup[] {
  const groups = RuntimeGroupSchema.array().parse(input)
  const first = groups[0]
  const ids = new Set<string>()
  const leaves = new Set<string>()
  const branches = new Set<string>()
  const kinds = new Map<string, boolean>()
  for (const group of groups) {
    validatePath(group.runtimeKey)
    if (ids.has(group.id)) throw new GroupedOutputError('OUTPUT_COLLISION', group.runtimeKey, 'Duplicate group in one output document')
    if (first && (group.outputPath !== first.outputPath || group.locale !== first.locale)) {
      throw new GroupedOutputError('OUTPUT_COLLISION', group.runtimeKey, 'Groups must belong to one output file and locale')
    }
    for (const [index, segment] of group.runtimeKey.entries()) {
      const prefix = JSON.stringify(group.runtimeKey.slice(0, index))
      const indices = typeof segment === 'number'
      if (leaves.has(prefix) || kinds.has(prefix) && kinds.get(prefix) !== indices) {
        throw new GroupedOutputError('OUTPUT_COLLISION', group.runtimeKey, 'Runtime groups require incompatible output containers')
      }
      kinds.set(prefix, indices)
      branches.add(prefix)
    }
    const address = JSON.stringify(group.runtimeKey)
    if (leaves.has(address) || branches.has(address)) throw new GroupedOutputError('OUTPUT_COLLISION', group.runtimeKey, 'Runtime group addresses overlap')
    leaves.add(address)
    ids.add(group.id)
  }
  return groups
}

function requireCompleteArrays(
  groups: readonly RuntimeGroup[], values: ReadonlyMap<string, string>, containers: readonly RuntimeContainer[], existing: RuntimeValue,
): void {
  interface ArrayWork { path: SourcePath; groups: RuntimeGroup[]; indices: number[]; requested: boolean }
  const arrays = new Map<string, ArrayWork>()
  function arrayAt(path: SourcePath): ArrayWork {
    const key = JSON.stringify(path)
    const existing = arrays.get(key)
    if (existing) return existing
    const created: ArrayWork = { path, groups: [], indices: [], requested: false }
    arrays.set(key, created)
    return created
  }
  for (const group of groups) {
    for (const [index, segment] of group.runtimeKey.entries()) {
      if (typeof segment !== 'number') continue
      const array = arrayAt(group.runtimeKey.slice(0, index))
      array.groups.push(group)
      if (values.has(group.id)) array.indices.push(segment)
    }
  }
  for (const container of containers) {
    for (const [index, segment] of container.path.entries()) if (typeof segment === 'number') arrayAt(container.path.slice(0, index)).indices.push(segment)
    if (container.kind === 'array') arrayAt(container.path).requested = true
  }
  for (const { path, groups: descendants, indices, requested } of arrays.values()) {
    if (!requested && indices.length === 0) continue
    const observation = readGroupedValue(existing, path)
    const length = observation.present && Array.isArray(observation.value) && observation.blockedAt === undefined ? observation.value.length : 0
    if (observation.present && !indices.some(index => index >= length)) continue
    for (const group of descendants) {
      const index = group.runtimeKey[path.length]
      if (typeof index === 'number' && index >= length && !values.has(group.id)) {
        throw new GroupedOutputError('GROUP_INCOMPLETE', path, `Array creation or extension requires group ${group.id}`)
      }
    }
  }
}

export function mergeGroupedValues(
  input: readonly RuntimeGroup[], values: ReadonlyMap<string, string>, options: Pick<GroupedEmitOptions, 'existing' | 'containers'> = {},
): RuntimeValue {
  const groups = groupDefinitions(input)
  const known = new Map(groups.map(group => [group.id, group]))
  for (const [id, value] of values) {
    if (!known.has(id)) throw new GroupedOutputError('UNKNOWN_GROUP', [], `No runtime definition for ${id}`)
    z.string().parse(value)
  }
  const containers = options.containers?.map(container => ({ path: validatePath(container.path), kind: z.enum(['object', 'array']).parse(container.kind) })) ?? []
  const arrayRoot = containers.some(container => container.path.length === 0 && container.kind === 'array')
    || typeof (groups[0]?.runtimeKey[0] ?? containers[0]?.path[0]) === 'number'
  const empty: RuntimeValue = arrayRoot ? [] : {}
  const document = validateDocument(options.existing === undefined ? empty : options.existing)
  requireCompleteArrays(groups, values, containers, document)
  for (const container of [...containers].sort((left, right) => left.path.length - right.path.length)) {
    if (container.path.length === 0) {
      if (container.kind === 'array' ? !Array.isArray(document) : !objectValue(document)) {
        throw new GroupedOutputError('OUTPUT_COLLISION', [], 'Root output blocks the required container')
      }
    } else setPath(document, container.path, container.kind === 'array' ? [] : {}, true)
  }
  for (const group of groups) {
    const value = values.get(group.id)
    if (value !== undefined) setPath(document, group.runtimeKey, value)
  }
  requireDenseArrays(document)
  return validateDocument(document)
}

function sortedValue(value: RuntimeValue): RuntimeValue {
  if (Array.isArray(value)) return value.map(sortedValue)
  if (objectValue(value)) return Object.fromEntries(Object.entries(value).sort(([left], [right]) => compareCodeUnits(left, right)).map(([key, child]) => [key, sortedValue(child)]))
  return value
}

export function serializeGroupedDocument(document: RuntimeValue, options: Pick<GroupedEmitOptions, 'indent' | 'sortKeys'> = {}): string {
  const validated = validateDocument(document)
  const indent = z.number().nonnegative().parse(options.indent ?? 2)
  return JSON.stringify(options.sortKeys === false ? validated : sortedValue(validated), null, indent) + '\n'
}

export function emitGroupedDocument(groups: readonly RuntimeGroup[], values: ReadonlyMap<string, string>, options: GroupedEmitOptions = {}): string {
  return serializeGroupedDocument(mergeGroupedValues(groups, values, options), options)
}

export function renderGroupedMessage(group: RuntimeGroup, values: ReadonlyMap<string, string>): string {
  const parts = group.members.map((member) => {
    const value = values.get(member.id)
    if (value === undefined) throw new GroupedOutputError('GROUP_INCOMPLETE', group.runtimeKey, `Missing member ${member.id}`)
    return z.string().parse(value)
  })
  if (parts.length === 0) throw new GroupedOutputError('GROUP_INCOMPLETE', group.runtimeKey, 'Runtime group has no members')
  return finalizeGroupedMessage(group, parts.join(' | '))
}

interface FormEdges { lead: string; trail: string }
const NO_EDGES: FormEdges = { lead: '', trail: '' }

const EDGE_UNIT = String.raw`(?:(?:<x id="\d+">)?\{'( +)'\}(?:<\/x>)?| +)`
const LEADING_EDGE = new RegExp(`^${EDGE_UNIT}*`)
const TRAILING_EDGE = new RegExp(`${EDGE_UNIT}*$`)

/** Spaces of an edge run; plain spaces count only at an outer edge, since vue-i18n trims them next to `|`. */
function edgeRunSpaces(run: string, outer: boolean): string {
  let spaces = ''
  for (const match of run.matchAll(new RegExp(EDGE_UNIT, 'g'))) spaces += match[1] ?? (outer ? match[0] : '')
  return spaces
}

function spaceEdges(value: string, outerLead = true, outerTrail = true): FormEdges {
  if (value.trim().length === 0 || trimSpaces(value).length === 0) return NO_EDGES
  return { lead: edgeRunSpaces(LEADING_EDGE.exec(value)?.[0] ?? '', outerLead), trail: edgeRunSpaces(TRAILING_EDGE.exec(value)?.[0] ?? '', outerTrail) }
}

/** Strips plain spaces and space literals at both ends. */
function trimSpaces(value: string): string {
  return value.replace(LEADING_EDGE, '').replace(TRAILING_EDGE, '')
}

/** Edge spaces of each target form, taken from the source form it renders; undefined for i18next. */
export function pipeFormEdges(group: RuntimeGroup): FormEdges[] | undefined {
  if (group.render.format === 'i18next') return undefined
  if (group.members[0]?.entry.pluralForm !== undefined) return group.members.map(member => spaceEdges(member.entry.value))
  const first = group.sourceMembers[0]
  if (!first) return undefined
  const tokenized = tokenize(first.entry.value, group.render.sourceInterpolation, { protectVueI18nSyntax: true }).tokenized
  const forms = splitPipePluralForms(tokenized)
  const source = forms.map((form, index) => spaceEdges(form, index === 0, index === forms.length - 1))
  const indices = group.render.sourceFormIndices
  return Array.from({ length: group.render.targetForms }, (_, index) => source[indices?.[index] ?? index] ?? NO_EDGES)
}

/** vue-i18n trims spaces next to `|`: inner edge spaces become `{' '}`, the outer ends stay plain; existing edges are replaced. */
function joinPipeForms(cores: readonly string[], edges: readonly FormEdges[]): string {
  const literal = (spaces: string) => spaces.length === 0 ? '' : `{'${spaces}'}`
  return cores.map((core, index) => {
    const edge = edges[index] ?? NO_EDGES
    return `${index === 0 ? edge.lead : literal(edge.lead)}${trimSpaces(core)}${index === cores.length - 1 ? edge.trail : literal(edge.trail)}`
  }).join(' | ')
}

/** Collapses equal count forms, then gives each form the edge spaces of its source form. */
export function finalizeGroupedMessage(group: RuntimeGroup, message: string): string {
  const value = group.countMessage && group.render.sourceForms === 1 ? collapseEqualPipeForms(message) : message
  const forms = splitPipePluralForms(value)
  const edges = pipeFormEdges(group)
  if (forms.length < 2 || edges === undefined || edges.length !== forms.length || edges.every(edge => !edge.lead && !edge.trail)) return value
  return joinPipeForms(forms, edges)
}

export function renderSourceGroupedMessage(input: RuntimeGroup): string {
  return renderSourceMessage(input, false)
}

export function projectSourceGroupedMessage(input: RuntimeGroup): string {
  return renderSourceMessage(input, true)
}

function renderSourceMessage(input: RuntimeGroup, sourceSyntax: boolean): string {
  const group = RuntimeGroupSchema.parse(input)
  const vue = group.render.format !== 'i18next'
  const outputInterpolation = (isRaw: boolean | undefined) => ({
    ...(sourceSyntax ? group.render.sourceInterpolation : group.render.interpolation),
    ...(vue && !sourceSyntax && isRaw !== true ? { escapeLiteral: escapeVueI18nLiteral } : {}),
  })
  const restore = (value: string, isRaw: boolean | undefined) => {
    const tokenized = tokenize(value, group.render.sourceInterpolation, { protectVueI18nSyntax: vue })
    return detokenize(tokenized.tokenized, outputInterpolation(isRaw), tokenized.variableSpacing)
  }
  const first = group.members[0]
  if (!first) throw new GroupedOutputError('GROUP_INCOMPLETE', group.runtimeKey, 'Runtime group has no source member')
  if (first.entry.pluralForm !== undefined) {
    const forms = group.members.map(member => restore(member.entry.value, member.entry.isRaw))
    const edges = group.members.map(member => spaceEdges(member.entry.value))
    return !vue || sourceSyntax || edges.every(edge => !edge.lead && !edge.trail) ? forms.join(' | ') : joinPipeForms(forms, edges)
  }
  const indices = group.render.sourceFormIndices
  if (indices === null || indices.every((index, position) => index === position) && indices.length === group.render.sourceForms) return restore(first.entry.value, first.entry.isRaw)
  const tokenized = tokenize(first.entry.value, group.render.sourceInterpolation, { protectVueI18nSyntax: vue })
  const source = splitPipePluralForms(tokenized.tokenized)
  if (source.length !== group.render.sourceForms) throw new GroupedOutputError('GROUP_INCOMPLETE', group.runtimeKey, 'Source pipe layout differs from its profile')
  const forms = indices.map((index) => {
    const value = source[index]
    if (value === undefined) throw new GroupedOutputError('GROUP_INCOMPLETE', group.runtimeKey, 'Source copy index is out of range')
    return detokenize(value.trim(), outputInterpolation(first.entry.isRaw), tokenized.variableSpacing)
  })
  return sourceSyntax ? forms.join(' | ') : joinPipeForms(forms, pipeFormEdges(group) ?? [])
}

function flattenedPath(path: SourcePath, flatKeys: boolean): SourcePath {
  if (!flatKeys) return path
  const result: SourcePath = []
  for (const segment of path) {
    const previous = result.at(-1)
    if (typeof segment === 'string' && typeof previous === 'string') result[result.length - 1] = `${previous}.${segment}`
    else result.push(segment)
  }
  return result
}

export function sourceRuntimeContainers(trees: readonly SourceTree[], flatKeys = false): RuntimeContainer[] {
  const containers: RuntimeContainer[] = []
  const metadata = SourceMetadataSchema.keyof()
  function walk(tree: SourceTree, path: SourcePath): void {
    if (tree.kind === 'array') {
      containers.push({ path: flattenedPath(path, flatKeys), kind: 'array' })
      for (const [index, child] of tree.items.entries()) walk(child, [...path, index])
    } else if (tree.kind === 'object') {
      const message = Object.keys(tree.directives).some(key => !metadata.safeParse(key.slice(key.indexOf('.$') + 1)).success)
      if (Object.keys(tree.children).length === 0 && !message) containers.push({ path: flattenedPath(path, flatKeys), kind: 'object' })
      for (const [key, child] of Object.entries(tree.children)) walk(child, [...path, key])
    }
  }
  for (const input of trees) walk(SourceTreeSchema.parse(input), [])
  return containers
}

export function emitSourceGroupedDocument(
  groups: readonly RuntimeGroup[], trees: readonly SourceTree[], options: GroupedEmitOptions & { flatKeys?: boolean } = {},
): string {
  const flatKeys = options.flatKeys ?? groups[0]?.render.flatKeys ?? false
  if (groups.some(group => group.render.flatKeys !== flatKeys)) throw new GroupedOutputError('OUTPUT_COLLISION', [], 'Source trees and groups require the same flat-key profile')
  const containers = [...sourceRuntimeContainers(trees, flatKeys), ...(options.containers ?? [])]
  return emitGroupedDocument(groups, new Map(groups.map(group => [group.id, renderSourceGroupedMessage(group)])), { ...options, containers })
}
