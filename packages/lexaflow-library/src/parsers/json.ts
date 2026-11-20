import { isPlainRecord } from '../utils/object.js'

export function parseJson(content: string): Record<string, unknown> {
  const trimmed = content.trim()
  if (trimmed === '') return {}

  try {
    const result: unknown = JSON.parse(trimmed)
    if (!isPlainRecord(result)) throw new Error('root must be an object')
    return result
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Failed to parse JSON: ${message}`)
  }
}
