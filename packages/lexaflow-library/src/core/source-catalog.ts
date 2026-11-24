import { extname, relative, resolve } from 'node:path'
import JSON5 from 'json5'
import { parse as parseYaml } from 'yaml'
import { z } from 'zod'
import type { ValidationIssue } from '../types/validation.js'
import {
  SourceEntrySchema,
  SourceMetadataSchema,
  type SourceCatalog,
  type SourceDirectiveValue,
  type SourceEntry,
  type SourceMetadata,
  type SourcePath,
  type SourceTree,
} from '../types/source-tree.js'

const CatalogOptionsSchema = z.strictObject({
  file: z.string().min(1),
  namespace: z.string(),
  contextSeparator: z.string().default(' > '),
  cwd: z.string().optional(),
})

export type SourceCatalogOptions = z.input<typeof CatalogOptionsSchema>

const RecordSchema = z.custom<Record<string, unknown>>((value) => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}, 'Expected a catalog object')

const PluralSchema = z.enum(['zero', 'one', 'two', 'few', 'many', 'other'])
const GenderSchema = z.enum(['male', 'female', 'neutral'])
const PluralDirectiveSchema = z.string().startsWith('$').transform(value => value.slice(1)).pipe(PluralSchema)
const GenderDirectiveSchema = z.string().startsWith('$').transform(value => value.slice(1)).pipe(GenderSchema)
const MetadataKeySchema = SourceMetadataSchema.keyof()

function childKey(parent: string, name: string): string {
  return parent ? `${parent}.${name}` : name
}

function directiveTarget(key: string, name: string) {
  if (name.startsWith('$')) return { key, directive: name }
  const suffix = name.indexOf('.$')
  if (suffix !== -1) return { key: childKey(key, name.slice(0, suffix)), directive: name.slice(suffix + 1) }
  return undefined
}

interface Member {
  key: string
  sourcePath: SourcePath
  value: string
  pluralForm?: SourceEntry['pluralForm']
  contextVariant?: SourceEntry['contextVariant']
}

export class SourceCatalogError extends Error {
  constructor(
    readonly code: 'SOURCE_INVALID' | 'SOURCE_COLLISION',
    readonly file: string,
    readonly sourcePath: SourcePath,
    detail: string,
    displayFile = file,
  ) {
    super(`${code} ${displayFile}:${JSON.stringify(sourcePath)}: ${detail}`)
    this.name = 'SourceCatalogError'
  }
}

export function buildSourceCatalog(input: unknown, options: SourceCatalogOptions): SourceCatalog {
  const config = CatalogOptionsSchema.parse(options)
  const cwd = resolve(config.cwd ?? process.cwd())
  const file = resolve(cwd, config.file)
  const displayFile = relative(cwd, file) || config.file
  const members: Member[] = []
  const identities = new Map<string, SourcePath>()
  const metadata = new Map<string, SourceMetadata>()
  const metadataPaths = new Map<string, SourcePath>()
  const activeContainers = new WeakSet<object>()

  function fail(path: SourcePath, detail: string, collision = false): never {
    throw new SourceCatalogError(collision ? 'SOURCE_COLLISION' : 'SOURCE_INVALID', file, path, detail, displayFile)
  }

  function addMember(key: string, directive: string, value: unknown, path: SourcePath): string {
    const parsedValue = z.string().safeParse(value)
    if (!parsedValue.success) fail(path, `Expected string for ${directive}; nested gender directives are unsupported`)
    const member: Member = { key, sourcePath: path, value: parsedValue.data }
    if (directive !== '$value') {
      const parts = directive.split('.')
      const first = parts[0] ?? ''
      const plural = PluralDirectiveSchema.safeParse(first)
      const gender = GenderDirectiveSchema.safeParse(first)
      if (parts.length === 1 && plural.success) member.pluralForm = plural.data
      else if (parts.length === 1 && gender.success) member.contextVariant = gender.data
      else if (parts.length === 2 && gender.success) {
        const comboPlural = PluralDirectiveSchema.safeParse(parts[1])
        if (!comboPlural.success) fail(path, `Unknown directive "${directive}"`)
        member.contextVariant = gender.data
        member.pluralForm = comboPlural.data
      } else fail(path, `Unknown directive "${directive}"`)
    }
    const identity = JSON.stringify([key, member.pluralForm ?? null, member.contextVariant ?? null])
    const previous = identities.get(identity)
    if (previous) fail(path, `Normalized identity "${key}" collides with ${JSON.stringify(previous)}`, true)
    identities.set(identity, path)
    members.push(member)
    return parsedValue.data
  }

  function addDirective(key: string, directive: string, value: unknown, path: SourcePath): SourceDirectiveValue {
    const metadataKey = MetadataKeySchema.safeParse(directive)
    if (metadataKey.success) {
      const field = SourceMetadataSchema.shape[metadataKey.data]
      const parsed = field.safeParse(value)
      if (!parsed.success || parsed.data === undefined) fail(path, `Invalid ${directive}: ${parsed.error?.issues[0]?.message ?? 'expected a value'}`)
      const identity = JSON.stringify([key, directive])
      const previous = metadataPaths.get(identity)
      if (previous) fail(path, `Duplicate ${directive} for "${key}"; first declared at ${JSON.stringify(previous)}`, true)
      metadataPaths.set(identity, path)
      const merged = SourceMetadataSchema.parse({ ...metadata.get(key), [directive]: parsed.data })
      metadata.set(key, merged)
      return parsed.data
    }
    if (key === '') fail(path, 'A message directive requires a named catalog key')
    return addMember(key, directive, value, path)
  }

  function walk(value: unknown, key: string, path: SourcePath): SourceTree {
    if (typeof value === 'string') {
      addMember(key, '$value', value, path)
      return { kind: 'string', value }
    }
    if (typeof value !== 'object' || value === null) fail(path, 'Expected a string, catalog object or dense array')
    if (activeContainers.has(value)) fail(path, 'Cyclic source containers are unsupported')
    activeContainers.add(value)
    try {
      if (Array.isArray(value)) {
        const items: SourceTree[] = []
        for (let index = 0; index < value.length; index++) {
          const itemPath = [...path, index]
          if (!Object.hasOwn(value, index)) fail(itemPath, 'Sparse arrays are unsupported')
          items.push(walk(value[index], `${key}.${index}`, itemPath))
        }
        return { kind: 'array', items }
      }
      const parsed = RecordSchema.safeParse(value)
      if (!parsed.success) fail(path, 'Expected a plain catalog object')
      const children: [string, SourceTree][] = []
      const directives: [string, SourceDirectiveValue][] = []
      for (const [name, child] of Object.entries(parsed.data)) {
        const childPath = [...path, name]
        const target = directiveTarget(key, name)
        if (target) directives.push([name, addDirective(target.key, target.directive, child, childPath)])
        else children.push([name, walk(child, childKey(key, name), childPath)])
      }
      return { kind: 'object', children: Object.fromEntries(children), directives: Object.fromEntries(directives) }
    } finally {
      activeContainers.delete(value)
    }
  }

  const root = RecordSchema.safeParse(input)
  if (!root.success) fail([], 'Source document must be a catalog object')
  const tree = walk(root.data, '', [])
  const entries = members.map((member): SourceEntry => {
    const parts = member.key.split('.')
    let context: string | undefined
    const prefixes = new Set(['', ...parts.map((_, index) => parts.slice(0, index + 1).join('.'))])
    for (const prefix of prefixes) {
      const guidance = metadata.get(prefix)
      if (guidance?.$contextOverride !== undefined) context = guidance.$contextOverride.trimEnd()
      else if (guidance?.$context !== undefined) {
        const own = guidance.$context.trimEnd()
        context = context ? `${context}${config.contextSeparator}${own}` : own
      }
    }
    const own = metadata.get(member.key)
    const parent = metadata.get(parts.slice(0, -1).join('.'))
    const example = own?.$example ?? ((member.pluralForm || member.contextVariant) ? parent?.$example : undefined)
    return SourceEntrySchema.parse({
      ...member,
      baseKey: member.key,
      file,
      namespace: config.namespace,
      ...(context !== undefined && { context }),
      ...(example !== undefined && { example }),
      ...(own?.$note !== undefined && { note: own.$note }),
      ...(own?.$maxLength !== undefined && { maxLength: own.$maxLength }),
      ...(own?.$raw !== undefined && { isRaw: own.$raw }),
      ...(own?.$countMessage !== undefined && { countMessage: own.$countMessage }),
    })
  })
  return { file, namespace: config.namespace, tree, entries }
}

const leafHints: ReadonlySet<string> = new Set(['$note', '$maxLength', '$countMessage', '$raw'])

export function unusedSourceHints(catalog: SourceCatalog, cwd: string): ValidationIssue[] {
  const keys = new Set(catalog.entries.map(entry => entry.key))
  const warnings: ValidationIssue[] = []
  function visit(node: SourceTree, key: string, path: SourcePath): void {
    if (node.kind === 'array') {
      node.items.forEach((item, index) => visit(item, `${key}.${index}`, [...path, index]))
    } else if (node.kind === 'object') {
      for (const name of Object.keys(node.directives)) {
        const target = directiveTarget(key, name)
        if (target && leafHints.has(target.directive) && !keys.has(target.key)) warnings.push({
          rule: 'SOURCE_HINT_UNUSED', file: relative(cwd, catalog.file), key: target.key,
          message: `${JSON.stringify([...path, name])}: ${target.directive} has no source message at ${JSON.stringify(target.key)}`,
        })
      }
      for (const [name, child] of Object.entries(node.children)) visit(child, childKey(key, name), [...path, name])
    }
  }
  visit(catalog.tree, '', [])
  return warnings
}

export function parseSourceCatalog(
  file: string,
  content: string,
  options: Omit<SourceCatalogOptions, 'file'>,
): SourceCatalog {
  let parsed: unknown
  try {
    if (content.trim() === '') parsed = {}
    else {
      switch (extname(file).toLowerCase()) {
        case '.json': parsed = JSON.parse(content.trim()); break
        case '.json5': parsed = JSON5.parse(content); break
        case '.yaml':
        case '.yml': parsed = parseYaml(content); break
        default: throw new Error(`Unsupported source format "${extname(file)}"`)
      }
    }
  } catch (error) {
    const cwd = resolve(options.cwd ?? process.cwd())
    const resolvedFile = resolve(cwd, file)
    throw new SourceCatalogError('SOURCE_INVALID', resolvedFile, [], error instanceof Error ? error.message : String(error), relative(cwd, resolvedFile))
  }
  return buildSourceCatalog(parsed, { ...options, file })
}
