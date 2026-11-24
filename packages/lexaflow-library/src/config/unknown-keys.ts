import { z } from 'zod'
import type { ValidationIssue } from '../types/validation.js'
import { AiFileConfigSchema, LexaflowConfigSchema } from './schema.js'

function editDistance(left: string, right: string): number {
  let row = Array.from({ length: right.length + 1 }, (_, index) => index)
  for (let i = 0; i < left.length; i++) {
    const next = [i + 1]
    for (let j = 0; j < right.length; j++) {
      next.push(Math.min(next[j]! + 1, row[j + 1]! + 1, row[j]! + Number(left[i] !== right[j])))
    }
    row = next
  }
  return row[right.length]!
}

function suggestion(key: string, choices: string[]): string | undefined {
  const limit = Math.min(3, Math.floor(key.length / 3))
  let closest: string | undefined
  let best = limit + 1
  for (const choice of choices) {
    if (Math.abs(key.length - choice.length) > limit) continue
    const distance = editDistance(key.toLowerCase(), choice.toLowerCase())
    if (distance < best) {
      closest = choice
      best = distance
    } else if (distance === best) closest = undefined
  }
  return closest
}

export function inspectConfigKeys<T>(input: T, file?: string): { config: T; warnings: ValidationIssue[] } {
  const warnings: ValidationIssue[] = []
  function visit<V>(value: V, schema: unknown, path: string): V {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return value
    if (schema instanceof z.ZodOptional || schema instanceof z.ZodDefault || schema instanceof z.ZodPrefault) {
      return visit(value, schema.unwrap(), path)
    }
    // Locale and glossary records accept user keys. Only named option objects need checking.
    if (!(schema instanceof z.ZodObject)) return value
    const fields = schema.shape
    const cleaned = { ...value }
    for (const key of Object.keys(value)) {
      if (!path && key === '$schema') continue
      const fullPath = path ? `${path}.${key}` : key
      if (Object.hasOwn(fields, key)) {
        Reflect.set(cleaned, key, visit(Reflect.get(value, key), !path && key === 'ai' ? AiFileConfigSchema : fields[key], fullPath))
      } else if (!(schema.def.catchall instanceof z.ZodNever)) {
        const replacement = suggestion(key, Object.keys(fields))
        warnings.push({ rule: 'CONFIG_UNKNOWN_KEY', file, key: fullPath,
          message: replacement ? `Unknown config key. Did you mean "${replacement}"?` : 'Unknown config key.' })
        // Unknown values must never be resolved as environment references.
        Reflect.deleteProperty(cleaned, key)
      }
    }
    return cleaned
  }
  return { config: visit(input, LexaflowConfigSchema.in, ''), warnings }
}
