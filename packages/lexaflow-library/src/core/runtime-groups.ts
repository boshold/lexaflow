import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import type { LexaflowConfig } from '../types/config.js'
import type { PluralForm } from '../types/entry.js'
import {
  RuntimeGroupSchema,
  RuntimePluralSchema,
  type RuntimeGroup,
  type RuntimeGroupMember,
  type RuntimeSourceMember,
} from '../types/runtime-group.js'
import { SourceEntrySchema, SourceTreeSchema, type SourceDirectiveValue, type SourceEntry, type SourcePath, type SourceTree } from '../types/source-tree.js'
import { compareCodeUnits } from '../utils/compare.js'
import { canonicalJson, createEntryId, createGroupId } from '../utils/identity.js'
import { OUTPUT_PATH_PRESETS, renderPathPattern } from '../utils/path-pattern.js'
import { DEFAULT_COUNT_VARIABLES, requiredPluralForms, resolvePluralProfile, type ResolvedPluralProfile } from './plurals.js'
import { SourceCatalogError } from './source-catalog.js'
import { isCountLabel } from './count-labels.js'
import { countPipePluralForms, parseTokens, tokenize } from './tokenizer.js'

const PLURAL_ORDER: PluralForm[] = ['zero', 'one', 'two', 'few', 'many', 'other']

function fail(entry: SourceEntry, detail: string, collision = false): never {
  throw new SourceCatalogError(collision ? 'SOURCE_COLLISION' : 'SOURCE_INVALID', entry.file, entry.sourcePath, detail)
}

function sourceMember(entry: SourceEntry, tree: SourceTree): RuntimeSourceMember {
  const path = [...entry.sourcePath]
  const last = path.at(-1)
  if (typeof last === 'string') {
    if (last.startsWith('$')) path.pop()
    else {
      const suffix = last.indexOf('.$')
      if (suffix !== -1) path[path.length - 1] = last.slice(0, suffix)
    }
  }
  if (path.length === 0 || path.map(String).join('.') !== entry.baseKey || entry.key !== entry.baseKey) {
    fail(entry, 'Source identity does not match its typed source path')
  }
  const containers: RuntimeSourceMember['containers'] = []
  let current: SourceTree | string | number | boolean = tree
  for (const [index, segment] of entry.sourcePath.entries()) {
    if (typeof current !== 'object' || current.kind === 'string') fail(entry, 'Source path does not address a catalog value')
    if (index < path.length) containers.push({ path: entry.sourcePath.slice(0, index), kind: current.kind })
    if (current.kind === 'array') {
      if (typeof segment !== 'number' || !Object.hasOwn(current.items, segment)) fail(entry, 'Source path requires an existing numeric array index')
      const child: SourceTree | undefined = current.items[segment]
      if (!child) fail(entry, 'Source path addresses a missing array item')
      current = child
    } else {
      if (typeof segment !== 'string') fail(entry, 'Source path requires a string object key')
      if (Object.hasOwn(current.children, segment)) {
        const child: SourceTree | undefined = current.children[segment]
        if (!child) fail(entry, 'Source path addresses a missing object key')
        current = child
      } else if (Object.hasOwn(current.directives, segment)) {
        const directive: SourceDirectiveValue | undefined = current.directives[segment]
        if (directive === undefined) fail(entry, 'Source path addresses a missing directive')
        current = directive
      } else fail(entry, 'Source path addresses a missing object key')
    }
  }
  const value = typeof current === 'object' && current.kind === 'string' ? current.value : current
  if (value !== entry.value) fail(entry, 'Source entry differs from the retained source tree')
  return { id: createEntryId(entry), entry, logicalPath: path, containers }
}

function flattenPath(path: readonly (string | number)[]): SourcePath {
  const output: SourcePath = []
  let keys: string[] = []
  for (const segment of path) {
    if (typeof segment === 'string') keys.push(segment)
    else {
      if (keys.length > 0) output.push(keys.join('.'))
      keys = []
      output.push(segment)
    }
  }
  if (keys.length > 0) output.push(keys.join('.'))
  return output
}

function memberOrder(left: RuntimeSourceMember, right: RuntimeSourceMember): number {
  return PLURAL_ORDER.indexOf(left.entry.pluralForm ?? 'other') - PLURAL_ORDER.indexOf(right.entry.pluralForm ?? 'other')
    || compareCodeUnits(left.id, right.id)
}

function originalMember(member: RuntimeSourceMember): RuntimeGroupMember {
  return { id: member.id, entry: member.entry, anchorId: null, recipe: 'source' }
}

function generatedMember(anchor: RuntimeSourceMember, pluralForm: PluralForm): RuntimeGroupMember {
  const entry = SourceEntrySchema.parse({ ...anchor.entry, pluralForm, generated: true })
  return { id: createEntryId(entry), entry, anchorId: anchor.id, recipe: 'clone-other' }
}

function sourceAnchor(members: readonly RuntimeSourceMember[]): RuntimeSourceMember {
  const anchor = members.find(member => member.entry.pluralForm === 'other')
  if (anchor) return anchor
  const first = members[0]
  if (!first) throw new Error('Runtime family has no source members')
  return fail(first.entry, 'Generated target plural forms require a source $other anchor')
}

interface AddressNode {
  segment?: string | number
  group?: RuntimeGroup
  childrenAreIndices?: boolean
  children: Map<string, AddressNode>
}

function validateAddresses(groups: readonly RuntimeGroup[]): void {
  const files = new Map<string, AddressNode>()
  for (const group of groups) {
    const first = group.sourceMembers[0]
    if (!first) throw new Error('Runtime group has no source members')
    let node = files.get(group.outputPath)
    if (!node) {
      node = { children: new Map() }
      files.set(group.outputPath, node)
    }
    for (const segment of group.runtimeKey) {
      if (node.group) fail(first.entry, `Runtime address ${JSON.stringify(group.runtimeKey)} overlaps ${node.group.id} in ${group.outputPath}`, true)
      const indices = typeof segment === 'number'
      if (node.childrenAreIndices !== undefined && node.childrenAreIndices !== indices) {
        fail(first.entry, `Runtime address requires both object and array containers in ${group.outputPath}`, true)
      }
      node.childrenAreIndices = indices
      const key = String(segment)
      let child = node.children.get(key)
      if (!child) {
        child = { segment, children: new Map() }
        node.children.set(key, child)
      } else if (typeof child.segment !== typeof segment) {
        fail(first.entry, `Runtime address confuses an object key and array index in ${group.outputPath}`, true)
      }
      node = child
    }
    if (node.group || node.children.size > 0) fail(first.entry, `Multiple groups target ${JSON.stringify(group.runtimeKey)} in ${group.outputPath}`, true)
    node.group = group
  }
}

function runtimeKeyOf(path: readonly (string | number)[], config: LexaflowConfig): SourcePath {
  return config.output.flatKeys ? flattenPath(path) : [...path]
}

function vueRuntimeKey(first: RuntimeSourceMember, config: LexaflowConfig): SourcePath {
  return runtimeKeyOf(first.entry.contextVariant ? [...first.logicalPath, first.entry.contextVariant] : first.logicalPath, config)
}

function buildGroups(
  entries: readonly SourceEntry[],
  trees: ReadonlyMap<string, SourceTree>,
  config: LexaflowConfig,
  locales: readonly string[],
  sourceOutput: boolean,
  countHints: ReadonlySet<string> = new Set(),
): RuntimeGroup[] {
  const parsedTrees = new Map([...trees].map(([file, tree]) => [file, SourceTreeSchema.parse(tree)]))
  const families = new Map<string, RuntimeSourceMember[]>()
  const identities = new Map<string, SourceEntry>()
  for (const input of entries) {
    const entry = SourceEntrySchema.parse(input)
    const tree = parsedTrees.get(entry.file)
    if (!tree) fail(entry, 'Retained source tree is missing for this source file')
    const member = sourceMember(entry, tree)
    const previous = identities.get(member.id)
    if (previous) fail(entry, `Source member ${member.id} also occurs at ${previous.file}:${JSON.stringify(previous.sourcePath)}`, true)
    identities.set(member.id, entry)
    const familyId = canonicalInputJson([entry.namespace, member.logicalPath, entry.contextVariant ?? null])
    const family = families.get(familyId) ?? []
    family.push(member)
    families.set(familyId, family)
  }

  const groups: RuntimeGroup[] = []
  const vue = config.outputFormat !== 'i18next'
  const pipeMode = config.output.pipePlurals ?? 'source'
  const decimals = config.output.pluralDecimals ?? 'last'
  const countVariables = [...new Set(config.output.countVariables ?? DEFAULT_COUNT_VARIABLES)].sort(compareCodeUnits)
  const targetLocales = [...new Set(locales)].sort(compareCodeUnits)
  for (const family of families.values()) {
    family.sort(memberOrder)
    const first = family[0]
    if (!first) continue
    const structured = family.some(member => member.entry.pluralForm !== undefined)
    if (structured && family.some(member => member.entry.pluralForm === undefined)) {
      fail(first.entry, 'A runtime leaf cannot combine $value and structured plural members', true)
    }
    const tokens = tokenize(first.entry.value, config.interpolation, { protectVueI18nSyntax: vue }).tokenized
    const sourceForms = structured ? family.length : vue ? countPipePluralForms(tokens) : 1
    const override = first.entry.countMessage
    if (override === false && (structured || sourceForms > 1)) fail(first.entry, '$countMessage: false needs a one-form value; this one has plural forms')
    const countVariable = parseTokens(tokens).some(token => countVariables.includes(token.name))
    const countLabel = countVariable && isCountLabel(tokens, countVariables)
    const countMessage = structured || (vue && pipeMode === 'cldr' && first.entry.isRaw !== true
      && (sourceForms > 1 || (override ?? (countVariable && !countLabel
        || !countVariable && !sourceOutput && countHints.has(createGroupId(first.entry.namespace, vueRuntimeKey(first, config)))))))
    const fill = !sourceOutput && (config.translation.fillPluralForms ?? !vue)
    const sourceCategories = family.flatMap(member => member.entry.pluralForm === undefined ? [] : [member.entry.pluralForm])
    const basePath = first.logicalPath

    for (const locale of targetLocales) {
      let requiredForms: PluralForm[] = [...sourceCategories]
      let targetForms = sourceForms
      let sourceFormIndices: readonly number[] | undefined
      if (vue) {
        let profile: ResolvedPluralProfile
        try {
          // The source-locale output of a one-form source stays that one form.
          const expand = countMessage && !(sourceOutput && !structured && sourceForms === 1)
          profile = resolvePluralProfile({ sourceForms, ...(structured ? { sourceCategories } : {}), countMessage: expand }, {
            mode: pipeMode, sourceLocale: config.sourceLocale, targetLocale: locale,
            overrides: config.output.pluralForms, decimals,
          })
        } catch (error) {
          if (error instanceof RangeError) fail(first.entry, error.message)
          throw error
        }
        targetForms = profile.forms
        sourceFormIndices = profile.sourceFormIndices
        if (profile.categories) requiredForms = [...profile.categories]
        if (structured && pipeMode === 'source' && fill) {
          if (requiredPluralForms(locale).some(form => !requiredForms.includes(form))) {
            fail(first.entry, 'Vue target plural expansion beyond the source profile requires CLDR mode; use pluralDecimals cldr for decimal-only categories')
          }
        }
      } else if (!vue && structured && fill) {
        requiredForms = PLURAL_ORDER.filter(form => sourceCategories.includes(form) || requiredPluralForms(locale).includes(form))
      }
      requiredForms = RuntimePluralSchema.array().parse(requiredForms)
      if (new Set(requiredForms).size !== requiredForms.length || targetForms < 1) fail(first.entry, 'Runtime plural form requirements must be nonempty and unique')
      const targetMembers = structured
        ? requiredForms.map(form => {
          const member = family.find(candidate => candidate.entry.pluralForm === form)
          return member ? originalMember(member) : generatedMember(sourceAnchor(family), form)
        })
        : family.map(originalMember)
      if (structured) targetForms = targetMembers.length
      const outputPath = resolve(renderPathPattern(config.output.path ?? OUTPUT_PATH_PRESETS[config.output.namespaceMode], {
        outputDir: config.outputDir, locale, namespace: first.entry.namespace,
      }))
      const render = {
        format: config.outputFormat,
        sourceLocale: config.sourceLocale,
        targetLocale: locale,
        sourceInterpolation: config.interpolation,
        interpolation: vue ? { prefix: '{', suffix: '}' } : { prefix: '{{', suffix: '}}' },
        flatKeys: config.output.flatKeys,
        pipePlurals: vue ? pipeMode : null,
        pluralDecimals: decimals,
        countVariables,
        fillPluralForms: fill,
        sourceForms,
        targetForms,
        sourceFormIndices: sourceFormIndices ?? null,
      }

      const addGroup = (members: RuntimeGroupMember[], sourceMembers: RuntimeSourceMember[], forms: PluralForm[]) => {
        let runtimeKey: SourcePath
        if (vue) runtimeKey = vueRuntimeKey(first, config)
        else {
          const path = [...basePath]
          const entry = members[0]?.entry
          if (!entry) throw new Error('Runtime group has no target members')
          const suffix = `${entry.contextVariant ? `_${entry.contextVariant}` : ''}${entry.pluralForm ? `_${entry.pluralForm}` : ''}`
          const last = path.at(-1)
          if (suffix && typeof last !== 'string') fail(entry, 'i18next cannot suffix a direct array index; put plural/gender messages under a named key in the array item')
          if (suffix && typeof last === 'string') path[path.length - 1] = `${last}${suffix}`
          runtimeKey = runtimeKeyOf(path, config)
        }
        groups.push(RuntimeGroupSchema.parse({
          id: createGroupId(first.entry.namespace, runtimeKey), locale, outputPath, runtimeKey,
          memberIds: [...new Set([...sourceMembers.map(member => member.id), ...members.map(member => member.id)])].sort(compareCodeUnits),
          sourceMembers, members, requiredForms: forms, countMessage,
          render: { ...render, targetForms: vue ? targetForms : 1 },
        }))
      }
      if (vue) addGroup(targetMembers, family, requiredForms)
      else {
        for (const member of targetMembers) {
          const sources = family.filter(source => source.id === (member.anchorId ?? member.id))
          addGroup([member], sources, member.entry.pluralForm ? [member.entry.pluralForm] : [])
        }
      }
    }
  }
  groups.sort((left, right) => compareCodeUnits(left.id, right.id) || compareCodeUnits(left.locale, right.locale))
  validateAddresses(groups)
  return groups
}

export function buildRuntimeGroups(
  entries: readonly SourceEntry[],
  trees: ReadonlyMap<string, SourceTree>,
  config: LexaflowConfig,
  countHints?: ReadonlySet<string>,
): RuntimeGroup[] {
  return buildGroups(entries, trees, config, config.targetLocales, false, countHints)
}

export function buildSourceRuntimeGroups(
  entries: readonly SourceEntry[],
  trees: ReadonlyMap<string, SourceTree>,
  config: LexaflowConfig,
): RuntimeGroup[] {
  return buildGroups(entries, trees, config, [config.sourceLocale], true)
}

function canonicalJsonPart(value: unknown): string | undefined {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : undefined
  if (typeof value !== 'object') return undefined
  const parts: string[] = []
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) {
      const part = Object.hasOwn(value, index) ? canonicalJsonPart(value[index]) : undefined
      if (part === undefined) return undefined
      parts.push(part)
    }
    return `[${parts.join(',')}]`
  }
  const prototype: unknown = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return undefined
  const entries: [string, unknown][] = Object.entries(value)
  for (const [key, child] of entries.sort(([left], [right]) => compareCodeUnits(left, right))) {
    const part = canonicalJsonPart(child)
    if (part === undefined) return undefined
    parts.push(`${JSON.stringify(key)}:${part}`)
  }
  return `{${parts.join(',')}}`
}

/** Same bytes as canonicalJson for plain JSON values without its per-node schema parse; anything else defers to it. */
export function canonicalInputJson(value: unknown): string {
  return canonicalJsonPart(value) ?? canonicalJson(value)
}

export function groupInputHash(group: RuntimeGroup): string {
  const memberInput = (member: RuntimeSourceMember) => ({
    id: member.id,
    path: member.logicalPath,
    containers: member.containers,
    value: member.entry.value,
    context: member.entry.context ?? null,
    example: member.entry.example ?? null,
    note: member.entry.note ?? null,
    maxLength: member.entry.maxLength ?? null,
    raw: member.entry.isRaw ?? null,
    plural: member.entry.pluralForm ?? null,
    gender: member.entry.contextVariant ?? null,
  })
  return createHash('sha256').update(canonicalInputJson({
    id: group.id,
    runtimeKey: group.runtimeKey,
    sourceMembers: [...group.sourceMembers].sort(memberOrder).map(memberInput),
    members: group.members.map(member => ({ id: member.id, recipe: member.recipe, anchorId: member.anchorId })),
    requiredForms: group.requiredForms,
    countMessage: group.countMessage,
    render: group.render,
  })).digest('hex')
}
