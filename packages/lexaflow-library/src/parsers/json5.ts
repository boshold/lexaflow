import JSON5 from 'json5'

export function parseJson5(content: string): Record<string, unknown> {
  const trimmed = content.trim()
  if (trimmed === '') return {}

  try {
    return JSON5.parse(trimmed) as Record<string, unknown>
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Failed to parse JSON5: ${message}`)
  }
}
