import { z } from 'zod'
import { SourcePathSchema } from '../types/source-tree.js'
import type { SourceEntry } from '../types/source-tree.js'
import { compareCodeUnits } from './compare.js'

const PluralSchema = z.enum(['zero', 'one', 'two', 'few', 'many', 'other'])
const GenderSchema = z.enum(['male', 'female', 'neutral'])

export const EntryIdentitySchema = z.tuple([z.string(), z.string(), PluralSchema.nullable(), GenderSchema.nullable()])
export const GroupIdentitySchema = z.tuple([z.string(), SourcePathSchema.min(1)])
export type EntryIdentity = z.infer<typeof EntryIdentitySchema>
export type GroupIdentity = z.infer<typeof GroupIdentitySchema>

export function createEntryId(entry: Pick<SourceEntry, 'namespace' | 'key' | 'pluralForm' | 'contextVariant'>): string {
  return JSON.stringify(EntryIdentitySchema.parse([entry.namespace, entry.key, entry.pluralForm ?? null, entry.contextVariant ?? null]))
}

export function parseEntryId(id: string): EntryIdentity {
  const parsed = EntryIdentitySchema.parse(JSON.parse(id))
  if (JSON.stringify(parsed) !== id) throw new Error('EntryId must use canonical JSON')
  return parsed
}

export function createGroupId(namespace: string, runtimeKey: readonly (string | number)[]): string {
  return JSON.stringify(GroupIdentitySchema.parse([namespace, runtimeKey]))
}

export function parseGroupId(id: string): GroupIdentity {
  const parsed = GroupIdentitySchema.parse(JSON.parse(id))
  if (JSON.stringify(parsed) !== id) throw new Error('GroupId must use canonical JSON')
  return parsed
}

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }
const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() => z.union([
  z.null(), z.boolean(), z.number(), z.string(), z.array(JsonValueSchema),
  z.preprocess((input) => {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return undefined
    const prototype: unknown = Object.getPrototypeOf(input)
    return prototype === Object.prototype || prototype === null ? Object.entries(input) : undefined
  }, z.array(z.tuple([z.string(), JsonValueSchema]))).transform(entries => Object.fromEntries(entries)),
]))

function serializeCanonical(value: JsonValue): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(serializeCanonical).join(',')}]`
  return `{${Object.keys(value).sort(compareCodeUnits).map(key => `${JSON.stringify(key)}:${serializeCanonical(value[key] ?? null)}`).join(',')}}`
}

export function canonicalJson(value: unknown): string {
  return serializeCanonical(JsonValueSchema.parse(value))
}
