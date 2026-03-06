export function parseJson(content: string): Record<string, unknown> {
  const trimmed = content.trim()
  if (trimmed === '') return {}

  try {
    return JSON.parse(trimmed) as Record<string, unknown>
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Failed to parse JSON: ${message}`)
  }
}
