import { parse } from 'yaml'
import { isPlainRecord } from '../utils/object.js'

export function parseYaml(content: string): Record<string, unknown> {
  const trimmed = content.trim()
  if (trimmed === '') return {}

  try {
    const result: unknown = parse(trimmed)
    if (result === null || result === undefined) return {}
    if (!isPlainRecord(result)) throw new Error('root must be an object')
    return result
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Failed to parse YAML: ${message}`)
  }
}
