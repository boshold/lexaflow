import { parse } from 'yaml'

export function parseYaml(content: string): Record<string, unknown> {
  const trimmed = content.trim()
  if (trimmed === '') return {}

  try {
    const result = parse(trimmed)
    if (result === null || result === undefined) return {}
    return result as Record<string, unknown>
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Failed to parse YAML: ${message}`)
  }
}
