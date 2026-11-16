import { existsSync, readFileSync } from 'node:fs'
import { z } from 'zod'
import type { OutputEmitter } from '../types/emitter.js'
import type { TranslatedEntry, TranslationEntry } from '../types/entry.js'
import { entryId } from '../utils/composite-key.js'
import { sortObjectKeys } from '../emitters/utils.js'
import { UsageError } from './errors.js'

/**
 * Output files of a hand-written locale at the JSON level. The emitters' parsers skip values they cannot map
 * to an entry (a pipe value with an unexpected number of plural forms, a string where variants are expected,
 * a number or null); for a hand-written locale such a value still counts as present and is never replaced.
 */

export type JsonPath = readonly string[]
type Path = JsonPath
const JsonObjectSchema = z.record(z.string(), z.unknown())
type JsonObject = Record<string, unknown>

function asObject(value: unknown): JsonObject | undefined {
  if (Array.isArray(value)) return undefined
  const parsed = JsonObjectSchema.safeParse(value)
  return parsed.success ? parsed.data : undefined
}

/** Leaf values by path; an empty object, an array, a number or null is a leaf. */
function leaves(value: unknown, prefix: Path = []): Array<{ path: Path; value: unknown }> {
  const object = asObject(value)
  if (object === undefined || (Object.keys(object).length === 0 && prefix.length > 0)) return [{ path: prefix, value }]
  return Object.entries(object).flatMap(([key, child]) => leaves(child, [...prefix, key]))
}

const pathKey = (path: Path): string => path.join('\u0000')

/** Paths and their prefixes, to find paths that overlap (one is a prefix of the other). */
class PathSet {
  private readonly exact = new Set<string>()
  private readonly prefixes = new Set<string>()

  add(path: Path): void {
    this.exact.add(pathKey(path))
    for (let length = 1; length <= path.length; length++) this.prefixes.add(pathKey(path.slice(0, length)))
  }

  overlaps(path: Path): boolean {
    if (this.prefixes.has(pathKey(path))) return true
    for (let length = 1; length < path.length; length++) {
      if (this.exact.has(pathKey(path.slice(0, length)))) return true
    }
    return false
  }
}

/** The existing value at `path`: the value itself, or a leaf at a prefix of it. */
function occupant(root: unknown, path: Path): { value: unknown } | undefined {
  let current = root
  for (const segment of path) {
    const object = asObject(current)
    if (object === undefined) return { value: current }
    if (!(segment in object)) return undefined
    current = object[segment]
  }
  return { value: current }
}

function setPath(root: JsonObject, path: Path, value: unknown): void {
  let current = root
  for (const segment of path.slice(0, -1)) {
    const next = asObject(current[segment])
    const child: JsonObject = next === undefined ? {} : { ...next }
    current[segment] = child
    current = child
  }
  const last = path[path.length - 1]
  if (last !== undefined) current[last] = value
}

/** JSON paths `emitter` writes for each entry, by entry id. */
function entryPaths(emitter: OutputEmitter, locale: string, entries: readonly TranslationEntry[]): Map<string, Path[]> {
  const paths = new Map<string, Path[]>()
  for (const entry of entries) {
    const content = emitter.emit([{ ...entry, translatedValue: 'x', targetLocale: locale }], locale, entry.namespace)
    paths.set(entryId(entry), leaves(JSON.parse(content)).map(leaf => leaf.path))
  }
  return paths
}

export interface HandWrittenFiles {
  /** JSON paths the emitter writes for each entry, by entry id */
  paths: Map<string, Path[]>
  /** Parsed output values, plus a stand-in for each entry whose place in the file holds a value the parser skipped */
  values: Map<string, string>
  /** Entries whose place holds a value the parser skipped, with that value */
  unmapped: Array<{ entry: TranslationEntry; value: unknown }>
  /** Leaves of the files that no entry writes to */
  extras: number
}

/**
 * Reads the output files of a hand-written locale on top of the values the emitter parsed (`parsed`); a file
 * that is not valid JSON stops the run.
 */
export function readHandWrittenFiles(
  emitter: OutputEmitter,
  outputDir: string,
  locale: string,
  entries: readonly TranslationEntry[],
  parsed: ReadonlyMap<string, string>,
): HandWrittenFiles {
  const paths = entryPaths(emitter, locale, entries)
  const result: HandWrittenFiles = { paths, values: new Map(parsed), unmapped: [], extras: 0 }
  const groups = new Map<string, string[]>()
  for (const namespace of new Set(entries.map(entry => entry.namespace))) {
    const outputPath = emitter.getOutputPath(outputDir, locale, namespace)
    groups.set(outputPath, [...groups.get(outputPath) ?? [], namespace])
  }
  for (const [outputPath, namespaces] of groups) {
    if (!existsSync(outputPath)) continue
    const root = existingJson(outputPath)
    const written = new PathSet()
    for (const entry of entries.filter(item => namespaces.includes(item.namespace))) {
      const id = entryId(entry)
      const entryPathList = paths.get(id) ?? []
      for (const path of entryPathList) written.add(path)
      if (parsed.has(id)) continue
      const found = entryPathList.map(path => occupant(root, path)).find(item => item !== undefined)
      if (found === undefined) continue
      result.values.set(id, typeof found.value === 'string' ? found.value : JSON.stringify(found.value))
      result.unmapped.push({ entry, value: found.value })
    }
    result.extras += leaves(root).filter(leaf => !written.overlaps(leaf.path)).length
  }
  return result
}

function existingJson(outputPath: string): unknown {
  try {
    return JSON.parse(readFileSync(outputPath, 'utf-8'))
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new UsageError(`${outputPath} is not valid JSON (${reason}); a hand-written locale file is never rewritten until it is fixed`)
  }
}

/**
 * Content for a hand-written locale file: the emitted content with every existing value laid over it, except
 * where an entry was translated in this run. Existing values no entry writes to are kept unless `prune`.
 */
export function keepHandWritten(
  outputPath: string,
  emitted: string,
  translated: readonly TranslatedEntry[],
  options: { paths: ReadonlyMap<string, Path[]>; expected: readonly TranslationEntry[]; prune: boolean; indent: number; sortKeys: boolean },
): string {
  if (!existsSync(outputPath)) return emitted
  const root = existingJson(outputPath)
  const translatedPaths = new PathSet()
  for (const entry of translated) for (const path of options.paths.get(entryId(entry)) ?? []) translatedPaths.add(path)
  const written = new PathSet()
  for (const entry of options.expected) for (const path of options.paths.get(entryId(entry)) ?? []) written.add(path)
  const result = asObject(JSON.parse(emitted)) ?? {}
  for (const leaf of leaves(root)) {
    if (leaf.path.length === 0 || translatedPaths.overlaps(leaf.path)) continue
    if (options.prune && !written.overlaps(leaf.path)) continue
    setPath(result, leaf.path, leaf.value)
  }
  return `${JSON.stringify(options.sortKeys ? sortObjectKeys(result) : result, null, options.indent)}\n`
}
