import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { buildDefaultConfig } from '../config/defaults.js'
import { emitSourceGroupedDocument, parseGroupedDocument, renderSourceGroupedMessage } from '../emitters/grouped.js'
import { GroupImportOptionsSchema } from '../types/group-engine.js'
import { validateCandidateGroup } from './message-gate.js'
import { buildSourceRuntimeGroups } from './runtime-groups.js'
import { buildSourceCatalog } from './source-catalog.js'
import { detokenize, tokenize } from './tokenizer.js'

const ConversionOptionsSchema = z.strictObject({
  format: GroupImportOptionsSchema.shape.format,
  file: z.string().min(1),
  locale: z.string().trim().min(1).optional(),
  cwd: z.string().min(1).optional(),
  knownSource: z.unknown().optional(),
})

export type RuntimeSourceConversionOptions = z.input<typeof ConversionOptionsSchema>

const CatalogObjectSchema = z.custom<Record<string, unknown>>((value) => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
})

export class RuntimeSourceConversionError extends Error {
  constructor(readonly code: 'SOURCE_INVALID' | 'IMPORT_LOSSY', detail: string) {
    super(`${code}: ${detail}`)
    this.name = 'RuntimeSourceConversionError'
  }
}

export function convertRuntimeToSource(input: unknown, options: RuntimeSourceConversionOptions): { source: Record<string, unknown>; imported: number } {
  const config = ConversionOptionsSchema.parse(options)
  let imported = 0
  const active = new WeakSet<object>()
  const vue = config.format !== 'i18next'
  function copy(value: unknown, convert: boolean): unknown {
    if (typeof value === 'string') {
      if (!convert) return value
      imported++
      if (!vue) return value
      const tokens = tokenize(value, { prefix: '{', suffix: '}' }, { protectVueI18nSyntax: true })
      return detokenize(tokens.tokenized, { prefix: '{{', suffix: '}}' }, tokens.variableSpacing)
    }
    if (typeof value !== 'object' || value === null || active.has(value)) {
      throw new RuntimeSourceConversionError('SOURCE_INVALID', 'Runtime catalogs require strings and acyclic object/array containers')
    }
    active.add(value)
    try {
      if (Array.isArray(value)) {
        if (Object.keys(value).length !== value.length || Object.getOwnPropertySymbols(value).length > 0) {
          throw new RuntimeSourceConversionError('SOURCE_INVALID', 'Runtime arrays require only dense numeric elements')
        }
        const result: unknown[] = []
        for (let index = 0; index < value.length; index++) {
          if (!Object.hasOwn(value, index)) throw new RuntimeSourceConversionError('SOURCE_INVALID', 'Sparse runtime arrays are unsupported')
          result.push(copy(value[index], convert))
        }
        return result
      }
      const object = CatalogObjectSchema.safeParse(value)
      if (!object.success || Object.getOwnPropertySymbols(value).length > 0) throw new RuntimeSourceConversionError('SOURCE_INVALID', 'Expected a plain runtime catalog object')
      return Object.fromEntries(Object.entries(object.data).map(([key, child]) => [key, copy(child, convert)]))
    } finally { active.delete(value) }
  }
  if (!CatalogObjectSchema.safeParse(input).success) throw new RuntimeSourceConversionError('SOURCE_INVALID', 'Runtime catalogs require an object root')
  const source = CatalogObjectSchema.parse(copy(input, true))
  const runtime = copy(input, false)
  try {
    const candidate = config.knownSource === undefined ? source : CatalogObjectSchema.parse(config.knownSource)
    const catalog = buildSourceCatalog(candidate, { file: config.file, namespace: '', ...(config.cwd === undefined ? {} : { cwd: config.cwd }) })
    const profile = buildDefaultConfig()
    profile.outputFormat = config.format
    profile.sourceLocale = config.locale ?? 'en'
    profile.output.sortKeys = false
    const groups = buildSourceRuntimeGroups(catalog.entries, new Map([[catalog.file, catalog.tree]]), profile)
    for (const group of groups) {
      const result = validateCandidateGroup(group, renderSourceGroupedMessage(group), { producer: 'import', htmlMessages: 'allow' })
      if (!result.accepted) throw new RuntimeSourceConversionError('IMPORT_LOSSY', 'Runtime message cannot pass source syntax validation')
    }
    const restored = parseGroupedDocument(emitSourceGroupedDocument(groups, [catalog.tree], { sortKeys: false }))
    if (!isDeepStrictEqual(restored, runtime)) throw new RuntimeSourceConversionError('IMPORT_LOSSY', 'Source rendering changes runtime paths, containers or messages')
    return { source: candidate, imported }
  } catch (error) {
    if (error instanceof RuntimeSourceConversionError) throw error
    throw new RuntimeSourceConversionError('IMPORT_LOSSY', 'Runtime catalog cannot be represented as a source catalog')
  }
}
