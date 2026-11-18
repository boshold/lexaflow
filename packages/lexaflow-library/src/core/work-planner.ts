import { readGroupedValue } from '../emitters/grouped.js'
import { isReservedTransactionResource } from '../lock/transaction.js'
import { GroupLockSchema } from '../lock/v8-schema.js'
import type { TargetState } from '../lock/v8-schema.js'
import { RuntimeGroupSchema, type RuntimeGroup } from '../types/runtime-group.js'
import type { SourcePath } from '../types/source-tree.js'
import { GroupPlanOptionsSchema, type GroupPlanOptions, type GroupPlanMetrics, type GroupWorkAction, type MessageWorkPlan, type MessageWorkSnapshot, type ObservedArrayWork, type OrphanGroup } from '../types/work-planner.js'
import { matchKeys } from '../utils/glob.js'
import { groupInputHash } from './runtime-groups.js'

export class WorkPlanError extends Error {
  constructor(readonly code: 'INVALID_OPTIONS' | 'OUTPUT_COLLISION' | 'OUTPUT_INVALID', message: string) {
    super(message)
    this.name = 'WorkPlanError'
  }
}
const pair = (group: { id: string; locale: string }) => JSON.stringify([group.id, group.locale])
const prefix = (parent: SourcePath, child: SourcePath) => parent.length <= child.length && parent.every((part, index) => part === child[index])
const sameBytes = (left: Uint8Array | null, right: Uint8Array) => left !== null && Buffer.from(left).equals(right)
function emptyMetrics(): GroupPlanMetrics {
  return { selected: 0, present: 0, missing: 0, outdated: 0, drifted: 0, untracked: 0, invalid: 0, protected: 0, countPending: 0, pending: 0, toTranslate: 0, raw: 0, skipped: 0 }
}
function canonical(snapshot: MessageWorkSnapshot, file: string): string {
  const identity = snapshot.canonicalResources.get(file)
  if (!identity) throw new WorkPlanError('OUTPUT_COLLISION', `Missing captured canonical resource identity: ${file}`)
  return identity
}
function preflight(snapshot: MessageWorkSnapshot, groups: readonly RuntimeGroup[]): void {
  const lock = canonical(snapshot, snapshot.lockFile)
  const inputs = new Set(snapshot.sourceFiles.map(file => canonical(snapshot, file)))
  const outputs = new Map<string, string>()
  interface AddressNode { leaf: boolean; children: Map<string | number, AddressNode> }
  const addresses = new Map<string, AddressNode>()
  const destinations = [snapshot.lockFile, ...groups.map(group => group.outputPath), ...snapshot.outputs.map(output => output.file), ...(snapshot.sourceArtifacts ?? []).map(artifact => artifact.file), ...(snapshot.orphans ?? []).map(orphan => orphan.file)]
  for (const file of destinations) {
    const identity = canonical(snapshot, file)
    if (isReservedTransactionResource(file) || isReservedTransactionResource(identity)) {
      throw new WorkPlanError('OUTPUT_COLLISION', `Reserved transaction destination: ${file}`)
    }
  }
  if (inputs.has(lock)) throw new WorkPlanError('OUTPUT_COLLISION', 'Lock aliases source input')
  for (const file of new Set([...snapshot.outputs.map(output => output.file), ...groups.map(group => group.outputPath)])) {
    const identity = canonical(snapshot, file)
    if (inputs.has(identity) || identity === lock) throw new WorkPlanError('OUTPUT_COLLISION', `Output aliases input or lock: ${file}`)
    outputs.set(identity, file)
  }
  for (const group of groups) {
    const identity = canonical(snapshot, group.outputPath)
    const root = addresses.get(identity) ?? { leaf: false, children: new Map() }
    addresses.set(identity, root)
    let node = root
    for (const segment of group.runtimeKey) {
      if (node.leaf) throw new WorkPlanError('OUTPUT_COLLISION', `Overlapping output groups: ${group.outputPath}`)
      const child = node.children.get(segment) ?? { leaf: false, children: new Map() }
      node.children.set(segment, child)
      node = child
    }
    if (node.leaf || node.children.size > 0) throw new WorkPlanError('OUTPUT_COLLISION', `Overlapping output groups: ${group.outputPath}`)
    node.leaf = true
  }
  const artifacts = new Set<string>()
  for (const artifact of snapshot.sourceArtifacts ?? []) {
    const identity = canonical(snapshot, artifact.file)
    if (identity === lock || outputs.has(identity) || artifacts.has(identity)) {
      throw new WorkPlanError('OUTPUT_COLLISION', `Source artifact aliases another destination: ${artifact.file}`)
    }
    artifacts.add(identity)
    if (inputs.has(identity) && !sameBytes(artifact.originalBytes, artifact.desiredBytes)) {
      throw new WorkPlanError('OUTPUT_COLLISION', `Source artifact would rewrite authoring input: ${artifact.file}`)
    }
  }
}
function observedArrays(snapshot: MessageWorkSnapshot, groups: readonly RuntimeGroup[]): ObservedArrayWork[] {
  const arrays = new Map<string, ObservedArrayWork>()
  const outputs = new Map(snapshot.outputs.map(output => [canonical(snapshot, output.file), output]))
  for (const group of groups) {
    for (const [index, segment] of group.runtimeKey.entries()) {
      if (typeof segment !== 'number') continue
      const path = group.runtimeKey.slice(0, index)
      const key = JSON.stringify([canonical(snapshot, group.outputPath), path])
      let array = arrays.get(key)
      if (!array) {
        const document = outputs.get(canonical(snapshot, group.outputPath))?.document
        array = { file: group.outputPath, path, existing: document === undefined ? undefined : readGroupedValue(document, path).value, descendants: [] }
        arrays.set(key, array)
      }
      array.descendants.push(group)
    }
  }
  return [...arrays.values()]
}

/** Pure planning over strict snapshots; canonical identities are supplied by preflight. */
export function planMessageWork(snapshot: MessageWorkSnapshot, inputGroups: readonly RuntimeGroup[], inputOptions: GroupPlanOptions = {}): MessageWorkPlan {
  const parsed = GroupPlanOptionsSchema.safeParse(inputOptions)
  if (!parsed.success) throw new WorkPlanError('INVALID_OPTIONS', parsed.error.issues.map(issue => issue.message).join('; '))
  const options = parsed.data
  const groups = RuntimeGroupSchema.array().parse(inputGroups)
  const lock = GroupLockSchema.parse(snapshot.lock)
  preflight(snapshot, groups)
  const outputs = new Map(snapshot.outputs.map(output => [output.file, output]))
  const outputsByResource = new Map(snapshot.outputs.map(output => [canonical(snapshot, output.file), output]))
  const observations = new Map(snapshot.outputs.flatMap(output => output.groups.map(group => [pair(group), group] as const)))
  const selectedKeys = options.keys === undefined ? undefined : new Set(matchKeys(groups.flatMap(group => group.members.map(member => member.entry.key)), options.keys))
  const selected = (group: RuntimeGroup) => (options.locales === undefined || options.locales.includes(group.locale))
    && (selectedKeys === undefined || group.members.some(member => selectedKeys.has(member.entry.key)))
  const preview = options.check || options.dry
  const acceptedCounts = new Set<string>()
  const plan: MessageWorkPlan = {
    options, actions: [], pending: [], metrics: emptyMetrics(), locales: {},
    diagnostics: snapshot.outputs.flatMap(output => output.diagnostics.map(diagnostic => ({ ...diagnostic, file: output.file }))),
    sourceArtifacts: preview ? [] : (snapshot.sourceArtifacts ?? []).filter(artifact => !sameBytes(artifact.originalBytes, artifact.desiredBytes)),
    prunes: [], arrays: [],
  }
  for (const group of groups) {
    if (!selected(group)) { plan.actions.push({ kind: 'unselected', group }); continue }
    const metrics = plan.locales[group.locale] ??= emptyMetrics()
    metrics.selected++
    const observed = observations.get(pair(group))
    if (!observed || !outputs.has(group.outputPath)) throw new WorkPlanError('OUTPUT_INVALID', `Missing strict snapshot for ${group.outputPath}: ${group.id}`)
    const state = options.resetLock ? undefined : lock.groups[group.id]?.targets[group.locale]
    const inputHash = groupInputHash(group)
    const present = observed.present
    const valid = present && observed.valid
    const stale = state !== undefined && state.inputHash !== inputHash
    const drift = present && state !== undefined && observed.observedHash !== state.valueHash
    const untracked = present && state === undefined
    const handWritten = options.handWrittenLocales.includes(group.locale)
    const acceptance = handWritten && valid && (untracked || drift)
    const refresh = handWritten && valid && stale && !untracked && !drift
    const protectedValue = present && (handWritten ? !refresh : options.humanEdits === 'preserve'
      && (untracked || drift || state?.origin === 'human' || state?.origin === 'baseline'))
    const observation = outputs.get(group.outputPath)?.observations.get(group.id)
    const acceptedCount = state?.count === true && !stale && !drift && state.valueHash === observed.observedHash
    if (acceptedCount) acceptedCounts.add(pair(group))
    const countPending = !handWritten && present && group.countMessage
      && (!valid || observation?.collapsedCount === true && !acceptedCount)
    metrics.present += Number(present)
    metrics.missing += Number(!present)
    metrics.invalid += Number(present && !valid)
    metrics.untracked += Number(untracked)
    metrics.outdated += Number(handWritten ? stale && present && !acceptance : stale)
    metrics.drifted += Number(!handWritten && drift)
    metrics.protected += Number(protectedValue)
    metrics.countPending += Number(countPending)
    const unresolved = options.mode === 'missing' ? !present : handWritten ? !present || refresh || !valid
      : !present || stale || !valid || untracked || drift || countPending
    if (unresolved) { plan.pending.push({ id: group.id, locale: group.locale }); metrics.pending++ }
    const eligible = options.mode === 'missing' ? !present : handWritten ? !present || refresh
      : !present || !protectedValue && (options.force || stale || !valid || untracked || drift || countPending)
    let action: GroupWorkAction = { kind: 'retain', group }
    if (eligible) {
      const raw = group.members.every(member => member.entry.isRaw === true)
      action = { kind: raw ? 'raw' : 'translate', group, inputHash, skipReview: handWritten }
    } else if (!preview && options.mode === 'incremental' && observed.observedHash !== undefined) {
      if (acceptance) {
        const accepted: TargetState = { origin: 'human', valueHash: observed.observedHash, inputHash,
          ...(group.countMessage ? { count: true } : {}) }
        action = { kind: 'accept', group, state: accepted }
      } else if (!handWritten && valid && drift && options.humanEdits === 'preserve' && state !== undefined) {
        action = { kind: 'record-drift', group, state: { origin: 'human', valueHash: observed.observedHash, inputHash: state.inputHash,
          ...(state.count ? { count: true } : {}) } }
      }
    }
    plan.actions.push(action)
  }
  const actionIndex = new Map(plan.actions.map((action, index) => [pair(action.group), index]))
  const arrays = observedArrays(snapshot, groups)
  for (const array of arrays) {
    const length = Array.isArray(array.existing) ? array.existing.length : 0
    const additions = array.descendants.filter(group => Number(group.runtimeKey[array.path.length]) >= length)
    if (additions.length === 0) continue
    const indices = new Set(additions.map(group => Number(group.runtimeKey[array.path.length])))
    const maximum = [...indices].reduce((maximum, index) => Math.max(maximum, index), -1)
    const complete = array.existing === undefined || Array.isArray(array.existing)
    const required = additions.map(group => {
      const index = actionIndex.get(pair(group))
      return index === undefined ? undefined : plan.actions[index]
    })
    const available = complete && indices.size === maximum - length + 1
      && required.every(action => action?.kind === 'translate' || action?.kind === 'raw')
    if (available) plan.arrays.push({ file: array.file, path: array.path, required: additions.map(group => ({ id: group.id, locale: group.locale })) })
    else for (const group of additions) {
      const index = actionIndex.get(pair(group))
      const action = index === undefined ? undefined : plan.actions[index]
      if (index !== undefined && (action?.kind === 'translate' || action?.kind === 'raw')) {
        plan.actions[index] = { kind: 'blocked', group }
        plan.diagnostics.push({ code: 'ARRAY_WORK_INCOMPLETE', severity: 'error', file: array.file, id: group.id, locale: group.locale, message: 'Array creation or append requires all new descendant groups' })
      }
    }
  }
  // Nested array refusal also withholds parent append dependencies.
  let changed = true
  while (changed) {
    changed = false
    for (const array of plan.arrays) {
      if (array.required.every(group => {
        const index = actionIndex.get(pair(group))
        const action = index === undefined ? undefined : plan.actions[index]
        return action?.kind === 'translate' || action?.kind === 'raw'
      })) continue
      for (const group of array.required) {
        const index = actionIndex.get(pair(group))
        const action = index === undefined ? undefined : plan.actions[index]
        if (index !== undefined && (action?.kind === 'translate' || action?.kind === 'raw')) {
          plan.actions[index] = { kind: 'blocked', group: action.group }
          changed = true
        }
      }
    }
  }
  plan.arrays = plan.arrays.filter(array => array.required.every(group => {
    const index = actionIndex.get(pair(group))
    return index !== undefined && plan.actions[index]?.kind !== 'blocked'
  }))
  if (options.prune && !preview) {
    const scopedOrphans = (snapshot.orphans ?? []).filter(orphan => (options.locales === undefined || options.locales.includes(orphan.locale))
      && (options.keys === undefined || matchKeys([orphan.path.map(String).join('.')], options.keys).length > 0))
    const tails = new Map<string, OrphanGroup[]>()
    for (const orphan of scopedOrphans) {
      const resource = canonical(snapshot, orphan.file)
      const output = outputsByResource.get(resource)
      if (!output) throw new WorkPlanError('OUTPUT_INVALID', `Missing orphan snapshot: ${orphan.file}`)
      if (groups.some(group => canonical(snapshot, group.outputPath) === resource && (prefix(group.runtimeKey, orphan.path) || prefix(orphan.path, group.runtimeKey)))) continue
      const numeric = orphan.path.findIndex(segment => typeof segment === 'number')
      if (numeric < 0) plan.prunes.push({ file: orphan.file, prune: { kind: 'property', path: orphan.path }, groups: [orphan], required: [] })
      else {
        const path = orphan.path.slice(0, numeric)
        const key = JSON.stringify([resource, path])
        const list = tails.get(key) ?? []
        list.push(orphan)
        tails.set(key, list)
      }
    }
    for (const orphans of tails.values()) {
      const first = orphans[0]
      if (!first) continue
      const numeric = first.path.findIndex(segment => typeof segment === 'number')
      const path = first.path.slice(0, numeric)
      const resource = canonical(snapshot, first.file)
      const document = outputsByResource.get(resource)?.document
      const value = document === undefined ? undefined : readGroupedValue(document, path).value
      const start = Math.min(...orphans.map(orphan => Number(orphan.path[numeric])))
      const all = (snapshot.orphans ?? []).filter(orphan => canonical(snapshot, orphan.file) === resource && prefix(path, orphan.path) && Number(orphan.path[numeric]) >= start)
      const selectedPairs = new Set(orphans.map(orphan => pair(orphan)))
      const expected = groups.filter(group => canonical(snapshot, group.outputPath) === resource && prefix(path, group.runtimeKey))
      const indices = new Set(orphans.map(orphan => Number(orphan.path[numeric])))
      if (Array.isArray(value) && indices.size === value.length - start && all.every(orphan => selectedPairs.has(pair(orphan)))
        && expected.every(group => Number(group.runtimeKey[numeric]) < start)) {
        const required: Array<{ id: string; locale: string }> = []
        const complete = expected.every(group => {
          const index = actionIndex.get(pair(group))
          const action = index === undefined ? undefined : plan.actions[index]
          if (action?.kind === 'translate' || action?.kind === 'raw') {
            required.push({ id: group.id, locale: group.locale })
            return true
          }
          return action?.kind !== 'blocked' && observations.get(pair(group))?.valid === true
        })
        if (complete) plan.prunes.push({ file: first.file, prune: { kind: 'array-tail', path, length: start }, groups: orphans, required })
      }
    }
  }
  for (const action of plan.actions) {
    if (action.kind === 'unselected') continue
    const metrics = plan.locales[action.group.locale]
    if (!metrics) continue
    if (action.kind === 'translate') metrics.toTranslate++
    else if (action.kind === 'raw') metrics.raw++
    else metrics.skipped++
  }
  const metricNames = ['selected', 'present', 'missing', 'outdated', 'drifted', 'untracked', 'invalid', 'protected', 'countPending', 'pending', 'toTranslate', 'raw', 'skipped'] as const
  for (const metrics of Object.values(plan.locales)) for (const name of metricNames) plan.metrics[name] += metrics[name]
  plan.diagnostics = plan.diagnostics.filter(diagnostic => !(diagnostic.code === 'COUNT_MESSAGE_UNVERIFIED'
    && diagnostic.id !== undefined && diagnostic.locale !== undefined && acceptedCounts.has(pair({ id: diagnostic.id, locale: diagnostic.locale }))))
  return plan
}
