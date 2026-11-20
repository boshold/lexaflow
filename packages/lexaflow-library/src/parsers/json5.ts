import JSON5 from 'json5'
import { isPlainRecord } from '../utils/object.js'

export function parseJson5(content: string): Record<string, unknown> {
  const trimmed = content.trim()
  if (trimmed === '') return {}

  try {
    const result: unknown = JSON5.parse(trimmed)
    if (!isPlainRecord(result)) throw new Error('root must be an object')
    return result
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Failed to parse JSON5: ${message}`)
  }
}
