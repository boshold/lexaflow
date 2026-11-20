import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { buildDefaultConfig, DEFAULT_AI } from '../../../src/config/defaults.js'
import { readOutputSnapshot } from '../../../src/core/output-snapshot.js'
import { buildRuntimeGroups, groupInputHash } from '../../../src/core/runtime-groups.js'
import { buildSourceCatalog } from '../../../src/core/source-catalog.js'
import { planMessageWork } from '../../../src/core/work-planner.js'
import type { TargetState } from '../../../src/lock/v8-schema.js'
import type { RuntimeGroup } from '../../../src/types/runtime-group.js'
import type { GroupPlanOptions, MessageWorkSnapshot } from '../../../src/types/work-planner.js'

const absentDocument = Symbol('absent')
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
function definitions(input: unknown = { greeting: 'Hello' }, locales = ['de'], count = false): RuntimeGroup[] {
  const config = buildDefaultConfig()
  config.sourceLocale = 'en'
  config.targetLocales = locales
  config.outputDir = '/project/output'
  if (count) { config.output.countVariables = ['count']; config.output.pipePlurals = 'cldr' }
  const catalog = buildSourceCatalog(input, { namespace: '', file: '/project/source.lexaflow.json' })
  return buildRuntimeGroups(catalog.entries, new Map([[catalog.file, catalog.tree]]), config)
}
function first(groups: readonly RuntimeGroup[]): RuntimeGroup {
  const group = groups[0]
  if (!group) throw new Error('Missing fixture group')
  return group
}
function state(group: RuntimeGroup, value = 'Hallo', changes: Partial<TargetState> = {}): TargetState {
  return { origin: 'machine', inputHash: groupInputHash(group), valueHash: hash(value), ...changes }
}
async function fixture(groups = definitions(), document: unknown = { greeting: 'Hallo' }, states: (group: RuntimeGroup) => TargetState | undefined = () => undefined): Promise<MessageWorkSnapshot> {
  const files = [...new Set(groups.map(group => group.outputPath))]
  const outputs = await Promise.all(files.map(file => readOutputSnapshot(file, groups.filter(group => group.outputPath === file), {
    io: { readFile: async () => {
      if (document === absentDocument) throw Object.assign(new Error('Absent'), { code: 'ENOENT' })
      return Buffer.from(JSON.stringify(document))
    } },
  })))
  const lock: MessageWorkSnapshot['lock'] = { version: 8, revision: 4, groups: {} }
  for (const group of groups) {
    const target = states(group)
    if (target) (lock.groups[group.id] ??= { targets: {} }).targets[group.locale] = target
  }
  const sourceFiles = ['/project/source.lexaflow.json']
  const lockFile = '/project/lexaflow.lock.json'
  return { lock, lockFile, sourceFiles, outputs, canonicalResources: new Map([...files, ...sourceFiles, lockFile].map(file => [file, file])) }
}
const actionKinds = (snapshot: MessageWorkSnapshot, groups: RuntimeGroup[], options: GroupPlanOptions = {}) => planMessageWork(snapshot, groups, options).actions.map(action => action.kind)

describe('pure grouped work planner', () => {
  it.each([
    { name: 'untracked', target: undefined, expected: 'retain', pending: 1 },
    { name: 'current machine', target: {}, expected: 'retain', pending: 0 },
    { name: 'stale machine', target: { inputHash: hash('old') }, expected: 'translate', pending: 1 },
    { name: 'human', target: { origin: 'human' }, expected: 'retain', pending: 0 },
    { name: 'stale baseline', target: { origin: 'baseline', inputHash: hash('old') }, expected: 'retain', pending: 1 },
    { name: 'manual drift', target: { valueHash: hash('previous'), inputHash: hash('old') }, expected: 'record-drift', pending: 1 },
  ] satisfies Array<{ name: string; target: Partial<TargetState> | undefined; expected: string; pending: number }>)('defaults incremental/preserve: $name', async ({ target, expected, pending }) => {
    const groups = definitions()
    const snapshot = await fixture(groups, { greeting: 'Hallo' }, group => target === undefined ? undefined : state(group, 'Hallo', target))
    const before = structuredClone(snapshot)
    const plan = planMessageWork(snapshot, groups)
    expect(plan.actions[0]?.kind).toBe(expected)
    expect(plan.metrics.pending).toBe(pending)
    expect(snapshot).toEqual(before)
    const action = plan.actions[0]
    if (action?.kind === 'record-drift') expect(action.state).toEqual({ origin: 'human', inputHash: hash('old'), valueHash: hash('Hallo') })
  })

  it('record-drift keeps the count memory of the previous state', async () => {
    const groups = definitions()
    const snapshot = await fixture(groups, { greeting: 'Hallo' }, group => state(group, 'previous', { count: true, inputHash: hash('old') }))
    const action = planMessageWork(snapshot, groups).actions[0]
    expect(action?.kind).toBe('record-drift')
    if (action?.kind === 'record-drift') expect(action.state).toEqual({ origin: 'human', inputHash: hash('old'), valueHash: hash('Hallo'), count: true })
  })

  it.each(['', 'Hallo', 'Broken {name'])('missing preserves every present value: %j', async value => {
    const groups = definitions()
    const snapshot = await fixture(groups, { greeting: value }, group => state(group, 'previous', { origin: 'human', inputHash: hash('old') }))
    const plan = planMessageWork(snapshot, groups, { mode: 'missing', humanEdits: 'replace' })
    expect(plan.actions[0]?.kind).toBe('retain')
    expect(plan.metrics.pending).toBe(0)
    expect(plan.metrics.toTranslate).toBe(0)
  })

  it('missing fills absent human leaves and works without an output or lock', async () => {
    const groups = definitions()
    const snapshot = await fixture(groups, {}, group => state(group, 'Hallo', { origin: 'human' }))
    expect(actionKinds(snapshot, groups, { mode: 'missing' })).toEqual(['translate'])
    expect(actionKinds(await fixture(groups, absentDocument), groups)).toEqual(['translate'])
    const absent = await fixture(groups, {})
    expect(planMessageWork(absent, groups).metrics).toMatchObject({ missing: 1, pending: 1, toTranslate: 1 })
  })

  it.each([
    { mode: 'missing', force: true }, { mode: 'missing', prune: true }, { mode: 'missing', resetLock: true },
    { includeAdopted: true }, { force: true, includeAdopted: true, humanEdits: 'preserve' },
  ] satisfies GroupPlanOptions[])('rejects contradictory options %j', async options => {
    expect(() => planMessageWork(awaitedSnapshot, [], options)).toThrow(expect.objectContaining({ code: 'INVALID_OPTIONS' }))
  })

  it('empty source and lock plan no provider work', () => {
    const plan = planMessageWork(awaitedSnapshot, [])
    expect(plan.actions).toEqual([])
    expect(plan.metrics).toMatchObject({ selected: 0, pending: 0, toTranslate: 0 })
  })

  it.each(['human', 'baseline'] as const)('force alone protects %s; replacement is explicit', async origin => {
    const groups = definitions()
    const snapshot = await fixture(groups, { greeting: 'Hallo' }, group => state(group, 'Hallo', { origin, inputHash: hash('old') }))
    expect(actionKinds(snapshot, groups, { force: true })).toEqual(['retain'])
    expect(actionKinds(snapshot, groups, { force: true, includeAdopted: true })).toEqual(['translate'])
    expect(actionKinds(snapshot, groups, { humanEdits: 'replace' })).toEqual(['translate'])
  })

  it('never records invalid drift as human acceptance', async () => {
    const groups = definitions()
    const snapshot = await fixture(groups, { greeting: 'Broken {name' }, group => state(group))
    const plan = planMessageWork(snapshot, groups)
    expect(plan.actions[0]?.kind).toBe('retain')
    expect(plan.metrics).toMatchObject({ invalid: 1, pending: 1, protected: 1 })
    expect(actionKinds(snapshot, groups, { humanEdits: 'replace' })).toEqual(['translate'])
  })

  it.each([
    { value: 'Hallo', target: undefined, kind: 'accept', pending: 0, protected: 1, outdated: 0 },
    { value: 'Edited', target: { inputHash: hash('old') }, kind: 'accept', pending: 0, protected: 1, outdated: 0 },
    { value: 'Hallo', target: { inputHash: hash('old'), origin: 'machine' }, kind: 'translate', pending: 1, protected: 0, outdated: 1 },
    { value: 'Hallo', target: { inputHash: hash('old'), origin: 'human' }, kind: 'retain', pending: 0, protected: 1, outdated: 1, outdatedProtected: 1 },
    { value: 'Hallo', target: { inputHash: hash('old'), origin: 'baseline' }, kind: 'retain', pending: 0, protected: 1, outdated: 1, outdatedProtected: 1 },
    { value: 'Broken {name', target: undefined, kind: 'retain', pending: 1, protected: 1, outdated: 0 },
  ] satisfies Array<{ value: string; target: Partial<TargetState> | undefined; kind: string; pending: number; protected: number; outdated: number; outdatedProtected?: number }>)('handwritten effective sets %j', async row => {
    const groups = definitions()
    const snapshot = await fixture(groups, { greeting: row.value }, group => row.target === undefined ? undefined : state(group, 'Hallo', row.target))
    for (const flags of [{}, { force: true }, { force: true, includeAdopted: true }, { humanEdits: 'replace' as const }]) {
      const plan = planMessageWork(snapshot, groups, { ...flags, handWrittenLocales: ['de'] })
      expect(plan.actions[0]?.kind).toBe(row.kind)
      const action = plan.actions[0]
      if (action?.kind === 'translate') expect(action.skipReview).toBe(true)
      expect(plan.metrics).toMatchObject({ pending: row.pending, protected: row.protected, outdated: row.outdated, outdatedProtected: row.outdatedProtected ?? 0, countPending: 0, drifted: 0 })
    }
    for (const flags of [{ check: true }, { dry: true }, { mode: 'missing' as const }]) {
      const plan = planMessageWork(snapshot, groups, { ...flags, handWrittenLocales: ['de'] })
      expect(plan.actions.some(action => action.kind === 'accept')).toBe(false)
      expect(plan.metrics.pending).toBe(flags.mode === 'missing' ? 0 : row.pending)
    }
  })

  it('handwritten and ordinary policy both protect stale human and baseline values', async () => {
    const groups = definitions()
    for (const origin of ['human', 'baseline'] as const) {
      const snapshot = await fixture(groups, { greeting: 'Hallo' }, group => state(group, 'Hallo', { origin, inputHash: hash('old') }))
      expect(actionKinds(snapshot, groups, { handWrittenLocales: ['de'] })).toEqual(['retain'])
      expect(actionKinds(snapshot, groups)).toEqual(['retain'])
    }
    const machine = await fixture(groups, { greeting: 'Hallo' }, group => state(group, 'Hallo', { origin: 'machine', inputHash: hash('old') }))
    expect(actionKinds(machine, groups, { handWrittenLocales: ['de'] })).toEqual(['translate'])
  })

  it('filters retain other locales and whole pipe/gender groups', async () => {
    const groups = definitions({ person: { '$male.$one': 'One man', '$male.$other': 'Many men', '$female.$one': 'One woman', '$female.$other': 'Many women' } }, ['de', 'fr'])
    const snapshot = await fixture(groups, { person: { male: 'Ein Mann | Viele Männer', female: 'Eine Frau | Viele Frauen' } }, group => state(group, 'old', { inputHash: hash('old') }))
    const plan = planMessageWork(snapshot, groups, { locales: ['de'], keys: 'person*', humanEdits: 'replace' })
    expect(plan.actions.filter(action => action.kind === 'translate')).toHaveLength(2)
    expect(plan.actions.filter(action => action.kind === 'unselected')).toHaveLength(2)
    expect(plan.metrics.selected).toBe(2)
    expect(plan.actions.filter(action => action.kind === 'translate').every(action => action.group.members.length === 2)).toBe(true)
  })

  it('requires matching acceptance for collapsed counts but keeps intentional accepted constants', async () => {
    const groups = definitions({ items: '{{count}} items' }, ['de'], true)
    const group = first(groups)
    expect(group.countMessage).toBe(true)
    for (const changes of [undefined, { count: true as const }, { count: true as const, inputHash: hash('old') }, { count: true as const, valueHash: hash('old') }]) {
      const snapshot = await fixture(groups, { items: '{count} Dinge' }, item => changes === undefined ? undefined : state(item, '{count} Dinge', changes))
      const plan = planMessageWork(snapshot, groups)
      expect(plan.metrics.countPending).toBe(changes?.count && !changes.inputHash && !changes.valueHash ? 0 : 1)
      expect(plan.metrics.invalid).toBe(0)
      if (plan.metrics.countPending === 0) expect(plan.diagnostics.some(diagnostic => diagnostic.code === 'COUNT_MESSAGE_UNVERIFIED')).toBe(false)
      expect(planMessageWork(snapshot, groups, { mode: 'missing' }).metrics.pending).toBe(0)
      expect(planMessageWork(snapshot, groups, { handWrittenLocales: ['de'], force: true }).metrics.toTranslate).toBe(changes?.inputHash ? 1 : 0)
    }
  })

  it('complete forms need no inferred state; partial plural forms remain invalid', async () => {
    const groups = definitions({ items: '{{count}} items' }, ['pl'], true)
    const group = first(groups)
    const complete = Array.from({ length: group.render.targetForms }, () => '{count} rzeczy').join(' | ')
    expect(planMessageWork(await fixture(groups, { items: complete }), groups).metrics.countPending).toBe(0)
    const partial = '{count} rzecz | {count} rzeczy'
    if (group.render.targetForms > 2) {
      const plan = planMessageWork(await fixture(groups, { items: partial }), groups, { handWrittenLocales: ['pl'], force: true })
      expect(plan.metrics).toMatchObject({ invalid: 1, pending: 1, toTranslate: 0 })
    }
  })

  it('source guidance changes freshness; policy/provider settings are outside translation inputs', async () => {
    const old = definitions({ greeting: { $value: 'Hello', $context: 'Old', $note: 'Note', $example: 'Example' } })
    const snapshot = await fixture(old, { greeting: 'Hallo' }, group => state(group))
    for (const guidance of [{ $context: 'Changed' }, { $note: 'Changed' }, { $example: 'Changed' }, { $value: 'Changed' }]) {
      const groups = definitions({ greeting: { $value: 'Hello', $context: 'Old', $note: 'Note', $example: 'Example', ...guidance } })
      expect(planMessageWork(snapshot, groups).metrics.toTranslate).toBe(1)
    }
    const config = buildDefaultConfig()
    config.sourceLocale = 'en'; config.targetLocales = ['de']; config.outputDir = '/project/output'
    config.adapter = 'ai'
    config.ai = { ...DEFAULT_AI, provider: 'codex', model: 'changed-model', glossary: { de: { Hello: 'Greeting' } }, customInstructions: ['Use a different style'] }
    const catalog = buildSourceCatalog({ greeting: { $value: 'Hello', $context: 'Old', $note: 'Note', $example: 'Example' } }, { namespace: '', file: '/project/source.lexaflow.json' })
    const changedPolicy = buildRuntimeGroups(catalog.entries, new Map([[catalog.file, catalog.tree]]), config)
    expect(planMessageWork(snapshot, changedPolicy).metrics.toTranslate).toBe(0)
  })

  it('plans raw generation separately from provider work', async () => {
    const groups = definitions({ code: { $value: 'CODE', $raw: true } })
    const plan = planMessageWork(await fixture(groups, {}), groups)
    expect(plan.actions[0]?.kind).toBe('raw')
    expect(plan.metrics).toMatchObject({ raw: 1, toTranslate: 0, pending: 1 })
  })
})

const awaitedSnapshot: MessageWorkSnapshot = { lock: { version: 8, revision: 0, groups: {} }, lockFile: '/lock', outputs: [], sourceFiles: [], canonicalResources: new Map([['/lock', '/lock']]) }

describe('array work and scoped prune', () => {
  it('blocks partial append while permitting independent siblings', async () => {
    const groups = definitions({ list: ['One', 'Two', 'Three'], sibling: 'Other' })
    const snapshot = await fixture(groups, { list: ['Eins'], orphan: 'Preserve' })
    const plan = planMessageWork(snapshot, groups, { mode: 'missing', keys: '{list.2,sibling}' })
    expect(plan.actions.filter(action => action.kind === 'translate').map(action => action.group.runtimeKey)).toEqual([['sibling']])
    expect(plan.actions.filter(action => action.kind === 'blocked').map(action => action.group.runtimeKey)).toEqual([['list', 2]])
    expect(plan.metrics).toMatchObject({ missing: 2, pending: 2, toTranslate: 1 })
    expect(plan.prunes).toEqual([])
    expect(snapshot.outputs[0]?.document).toEqual({ list: ['Eins'], orphan: 'Preserve' })
  })

  it.each([{}, { list: ['Eins'] }])('requires all new descendant successes for create/append: %j', async document => {
    const groups = definitions({ list: ['One', 'Two', 'Three'] })
    const plan = planMessageWork(await fixture(groups, document), groups, { mode: 'missing' })
    expect(plan.metrics.toTranslate).toBe('list' in document ? 2 : 3)
    expect(plan.arrays).toHaveLength(1)
    expect(plan.arrays[0]?.required).toHaveLength('list' in document ? 2 : 3)
  })

  it('nested incomplete work withholds the entire new outer index', async () => {
    const groups = definitions({ list: [{ title: 'One', nested: ['Two', 'Three'] }], other: 'Other' })
    const plan = planMessageWork(await fixture(groups, {}), groups, { keys: '{list.0.title,list.0.nested.0,other}' })
    expect(plan.actions.filter(action => action.kind === 'translate').map(action => action.group.runtimeKey)).toEqual([['other']])
    expect(plan.arrays).toEqual([])
  })

  it('preserves existing array entries even when invalid or unselected', async () => {
    const groups = definitions({ list: ['One', 'Two'] })
    const snapshot = await fixture(groups, { list: ['Broken {name', 'Zwei', 'Orphan'] })
    const plan = planMessageWork(snapshot, groups, { mode: 'missing' })
    expect(plan.actions.every(action => action.kind === 'retain')).toBe(true)
    expect(plan.metrics.pending).toBe(0)
    expect(plan.prunes).toEqual([])
  })

  it('prunes only scoped orphan properties and complete contiguous array tails', async () => {
    const groups = definitions({ list: ['One'], current: 'Current' })
    const snapshot = await fixture(groups, { list: ['Eins', 'Two', 'Three'], orphan: 'Old', other: 'Keep' })
    const file = first(groups).outputPath
    snapshot.orphans = [
      { file, locale: 'de', id: '["",["list",1]]', path: ['list', 1] },
      { file, locale: 'de', id: '["",["list",2]]', path: ['list', 2] },
      { file, locale: 'de', id: '["",["orphan"]]', path: ['orphan'] },
      { file, locale: 'fr', id: '["",["other"]]', path: ['other'] },
    ]
    expect(planMessageWork(snapshot, groups).prunes).toEqual([])
    expect(planMessageWork(snapshot, groups, { prune: true, keys: 'list.1' }).prunes).toEqual([])
    const plan = planMessageWork(snapshot, groups, { prune: true, locales: ['de'] })
    expect(plan.prunes.map(action => action.prune)).toEqual([
      { kind: 'property', path: ['orphan'] }, { kind: 'array-tail', path: ['list'], length: 1 },
    ])
    expect(planMessageWork(snapshot, groups, { prune: true, dry: true }).prunes).toEqual([])
  })
})

describe('canonical destinations and provider-free source synchronization', () => {
  it('rejects canonical input/output and metadata aliases before actions', async () => {
    const groups = definitions()
    for (const alias of ['/project/source.lexaflow.json', '/project/lexaflow.lock.json']) {
      const snapshot = await fixture(groups)
      snapshot.canonicalResources = new Map([...snapshot.canonicalResources, [first(groups).outputPath, alias]])
      expect(() => planMessageWork(snapshot, groups)).toThrow(expect.objectContaining({ code: 'OUTPUT_COLLISION' }))
    }
  })

  it('rejects same physical leaf across locales while allowing distinct groups in shared files', async () => {
    const groups = definitions({ greeting: 'Hello' }, ['de', 'fr'])
    const snapshot = await fixture(groups)
    snapshot.canonicalResources = new Map([...snapshot.canonicalResources, ...groups.map(group => [group.outputPath, '/physical/shared.json'] as const)])
    expect(() => planMessageWork(snapshot, groups)).toThrow(expect.objectContaining({ code: 'OUTPUT_COLLISION' }))
    const shared = definitions({ first: 'First', second: 'Second' })
    expect(planMessageWork(await fixture(shared, {}), shared).metrics.toTranslate).toBe(2)
  })

  it.each([
    '/project/output.json.lexaflow-transaction.json',
    '/project/owned.lexaflow-write/messages.json',
    '/project/output.json.lexaflow-12345678-1234-1234-1234-123456789abc.stage',
    '/project/output.json.lexaflow-12345678-1234-1234-1234-123456789abc.backup/messages.json',
  ])('rejects reserved protocol paths and ancestor directories: %s', async file => {
    const groups = definitions()
    const snapshot = await fixture(groups)
    snapshot.sourceArtifacts = [{ file, originalBytes: null, desiredBytes: Buffer.from('{}') }]
    snapshot.canonicalResources = new Map([...snapshot.canonicalResources, [file, file]])
    expect(() => planMessageWork(snapshot, groups)).toThrow(expect.objectContaining({ code: 'OUTPUT_COLLISION' }))
  })

  it('source sync remains independent of target filters, but preview never writes', async () => {
    const groups = definitions()
    const snapshot = await fixture(groups)
    const file = '/project/source-output/en.json'
    snapshot.canonicalResources = new Map([...snapshot.canonicalResources, [file, file]])
    snapshot.sourceArtifacts = [{ file, originalBytes: Buffer.from('old'), desiredBytes: Buffer.from('new') }]
    const plan = planMessageWork(snapshot, groups, { locales: ['fr'] })
    expect(plan.metrics.selected).toBe(0)
    expect(plan.sourceArtifacts).toHaveLength(1)
    expect(planMessageWork(snapshot, groups, { check: true }).sourceArtifacts).toEqual([])
    expect(planMessageWork(snapshot, groups, { dry: true }).sourceArtifacts).toEqual([])
    snapshot.sourceArtifacts = [{ file, originalBytes: Buffer.from('same'), desiredBytes: Buffer.from('same') }]
    expect(planMessageWork(snapshot, groups).sourceArtifacts).toEqual([])
  })

  it('allows exact source-input artifact no-op, refuses compilation over authoring DSL', async () => {
    const groups = definitions()
    const snapshot = await fixture(groups)
    const file = '/project/source.lexaflow.json'
    snapshot.sourceArtifacts = [{ file, originalBytes: Buffer.from('{"$value":"Hello"}'), desiredBytes: Buffer.from('{"$value":"Hello"}') }]
    expect(planMessageWork(snapshot, groups).sourceArtifacts).toEqual([])
    snapshot.sourceArtifacts = [{ file, originalBytes: Buffer.from('{"$value":"Hello"}'), desiredBytes: Buffer.from('"Hello"') }]
    expect(() => planMessageWork(snapshot, groups)).toThrow(expect.objectContaining({ code: 'OUTPUT_COLLISION' }))
  })

  it('requires explicit resolver identities instead of lexical alias guesses', async () => {
    const groups = definitions()
    const snapshot = await fixture(groups)
    snapshot.canonicalResources = new Map()
    expect(() => planMessageWork(snapshot, groups)).toThrow(expect.objectContaining({ code: 'OUTPUT_COLLISION' }))
  })
})

describe('prune dependencies and canonical scope', () => {
  async function aliasSnapshot(snapshot: MessageWorkSnapshot, alias = '/project/alias.json'): Promise<string> {
    const output = snapshot.outputs[0]
    if (!output) throw new Error('Missing output fixture')
    snapshot.outputs = [...snapshot.outputs, { ...output, file: alias, groups: [], observations: new Map() }]
    const identity = snapshot.canonicalResources.get(output.file)
    if (!identity) throw new Error('Missing canonical fixture identity')
    snapshot.canonicalResources = new Map([...snapshot.canonicalResources, [alias, identity]])
    return alias
  }

  it('withholds tail prune until every generated retained descendant succeeds', async () => {
    const groups = definitions({ list: ['One', 'Two'] })
    const snapshot = await fixture(groups, { list: ['Eins', 'Zwei', 'Old'] }, group => state(group, group.runtimeKey[1] === 0 ? 'Eins' : 'Zwei', { inputHash: hash('old') }))
    const file = first(groups).outputPath
    snapshot.orphans = [{ file, locale: 'de', id: '["",["list",2]]', path: ['list', 2] }]
    const plan = planMessageWork(snapshot, groups, { prune: true })
    expect(plan.prunes).toHaveLength(1)
    const prune = plan.prunes[0]
    expect(prune?.required).toEqual(groups.map(group => ({ id: group.id, locale: group.locale })))
    const successful = new Set([first(groups).id])
    expect(plan.prunes.filter(action => action.required.every(group => successful.has(group.id)))).toEqual([])
    for (const group of groups) successful.add(group.id)
    expect(plan.prunes.filter(action => action.required.every(group => successful.has(group.id)))).toEqual([prune])
  })

  it('permits validated existing descendants and withholds invalid retained containers', async () => {
    const groups = definitions({ list: ['One'] })
    for (const value of ['Eins', 'Broken {name']) {
      const snapshot = await fixture(groups, { list: [value, 'Old'] }, group => state(group, value))
      snapshot.orphans = [{ file: first(groups).outputPath, locale: 'de', id: '["",["list",1]]', path: ['list', 1] }]
      const plan = planMessageWork(snapshot, groups, { prune: true, keys: 'list.1' })
      if (value === 'Eins') {
        expect(plan.prunes).toHaveLength(1)
        expect(plan.prunes[0]?.required).toEqual([])
      } else expect(plan.prunes).toEqual([])
    }
  })

  it.each([{ path: ['person'] }, { path: ['person', 'name'] }, { path: ['person', 'name', 'child'] }])('preserves canonical active and unselected typed overlap $path', async ({ path }) => {
    const groups = definitions({ person: { name: 'Name' } })
    const snapshot = await fixture(groups, { person: { name: 'Name' } })
    const alias = await aliasSnapshot(snapshot)
    snapshot.orphans = [{ file: alias, locale: 'fr', id: JSON.stringify(['', path]), path }]
    for (const keys of [undefined, '*']) expect(planMessageWork(snapshot, groups, { prune: true, keys, locales: ['fr'] }).prunes).toEqual([])
    expect(planMessageWork(snapshot, groups, { prune: true }).prunes).toEqual([])
  })

  it('permits distinct canonical leaves and keeps numeric object keys distinct', async () => {
    const groups = definitions({ list: { '0': 'Object key' } })
    const snapshot = await fixture(groups, { list: { '0': 'Object key' }, orphan: 'Old' })
    const alias = await aliasSnapshot(snapshot)
    snapshot.orphans = [{ file: alias, locale: 'de', id: '["",["orphan"]]', path: ['orphan'] }]
    expect(planMessageWork(snapshot, groups, { prune: true }).prunes.map(action => action.prune)).toEqual([{ kind: 'property', path: ['orphan'] }])
    snapshot.orphans = [{ file: alias, locale: 'de', id: '["",["list",0]]', path: ['list', 0] }]
    expect(planMessageWork(snapshot, groups, { prune: true }).prunes).toEqual([])
  })

  it('canonical tail scope includes generation and active descendants through other aliases', async () => {
    const groups = definitions({ list: ['One'] })
    const snapshot = await fixture(groups, { list: ['Eins', 'Old'] }, group => state(group, 'Eins', { inputHash: hash('old') }))
    const alias = await aliasSnapshot(snapshot)
    snapshot.orphans = [{ file: alias, locale: 'de', id: '["",["list",1]]', path: ['list', 1] }]
    const plan = planMessageWork(snapshot, groups, { prune: true })
    expect(plan.prunes[0]?.required).toEqual([{ id: first(groups).id, locale: 'de' }])
    snapshot.orphans = [{ file: alias, locale: 'de', id: '["",["list",0]]', path: ['list', 0] }]
    expect(planMessageWork(snapshot, groups, { prune: true }).prunes).toEqual([])
  })

  it('combines alias tail scope and refuses partly selected canonical tails', async () => {
    const groups = definitions({ list: ['One'] })
    const snapshot = await fixture(groups, { list: ['Eins', 'Old', 'Unselected'] })
    const alias = await aliasSnapshot(snapshot)
    snapshot.orphans = [
      { file: alias, locale: 'de', id: '["",["list",1]]', path: ['list', 1] },
      { file: first(groups).outputPath, locale: 'fr', id: '["",["list",2]]', path: ['list', 2] },
    ]
    expect(planMessageWork(snapshot, groups, { prune: true, locales: ['de'] }).prunes).toEqual([])
    expect(planMessageWork(snapshot, groups, { prune: true }).prunes).toHaveLength(1)
  })

  it('combines complete append dependencies across canonical aliases', async () => {
    const groups = definitions({ list: ['One', 'Two'] }).map((group, index) => ({ ...group, outputPath: `/project/output/alias-${index}.json` }))
    const snapshot = await fixture(groups, {})
    snapshot.canonicalResources = new Map([...snapshot.canonicalResources, ...groups.map(group => [group.outputPath, '/physical/shared.json'] as const)])
    const plan = planMessageWork(snapshot, groups, { mode: 'missing' })
    expect(plan.arrays).toHaveLength(1)
    expect(plan.arrays[0]?.required).toHaveLength(2)
    expect(planMessageWork(snapshot, groups, { mode: 'missing', keys: 'list.1' }).metrics.toTranslate).toBe(0)
  })
})
